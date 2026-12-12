// --- Bulk-rename modal: F2 on a multi-selection. ONE stem input + a
// numbering-style picker, with a live preview of every old -> new name
// (extensions preserved in ../fs/bulk-rename). enter applies, esc/scrim/X
// cancels, validation errors render in the footer and keep the modal open.
// Widget-extraction seam (see ui-dialogs.ts): all live deps arrive via ctx. ---

import { Box, type CliRenderer, Input, type MouseEvent, Text } from "@opentui/core";
import path from "node:path";
import { applySurface, btnSurface, fit, floatSurface, repaintEscHint } from "./style";
import { makeFloatPanel } from "./float-panel";
import { openModalScrim } from "./ui-dialogs";
import { bulkRenameNames, planBulkRename, type BulkRenamePair, type BulkRenameStyle } from "../fs/bulk-rename";
import type { Theme } from "../config/config";
import type { UiStyle } from "../config/config-schema";
import { FLOAT_Z, type Floats } from "./floats";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import { pointerOnly, textButton, type SlotElement } from "./ui-slots";

type BulkRenameCtx = {
  renderer(): CliRenderer;
  byId(id: string): MaybeNode;
  rootAdd(node: unknown): void;
  destroyChildren(node: unknown): void;
  stripSelectable(): void;
  escHintBtn(id: string, onClose: () => void): SlotElement;
  drainIconQueue(): void | Promise<void>;
  colors(): Theme;
  uiStyle(): UiStyle;
  floats: Floats;
  performBulkRename(pairs: BulkRenamePair[]): void | Promise<void>;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

const PANEL_W = 76;
const LABEL_W = 9;
const MAX_PREVIEW = 14;
const EMPTY_ERROR = "\u00A0";
const STYLES: BulkRenameStyle[] = ["plain", "pad", "paren"];
const STYLE_LABELS: Record<BulkRenameStyle, string> = { plain: "1", pad: "01", paren: "(1)" };

// fixed-width modal, clamped to the terminal (the preview names ellipsize);
// the preview row count shrinks on short terminals instead of overflowing.
export const bulkRenamePanelWidth = (termW: number): number => Math.max(24, Math.min(PANEL_W, termW - 2));
export const bulkRenameRows = (termH: number): number => Math.max(1, Math.min(MAX_PREVIEW, termH - 10));

const trunc = (s: string, w: number): string => fit(s, w);

export const makeBulkRename = (ctx: BulkRenameCtx) => {
  let items: Array<{ path: string }> = [];
  let value = "";
  let style: BulkRenameStyle = "plain";
  let panelW = PANEL_W;
  let previewRows = MAX_PREVIEW;

  const setError = (msg: string): void => {
    const el = ctx.byId("tfm-bulkrename-error");
    if (el) {
      el.content = msg || EMPTY_ERROR;
      // paint the live ansi1 every time: an empty error skipped the theme
      // repaint's fg, so a later invalid submit showed the old palette
      try {
        el.fg = ctx.colors().ansi1;
      } catch {}
    }
  };

  const renderPreview = (): void => {
    const box = ctx.byId("tfm-bulkrename-preview");
    if (!box) return;
    const c = ctx.colors();
    ctx.destroyChildren(box);
    const stem = value.trim();
    const names = stem ? bulkRenameNames(items, stem, style) : [];
    const nameW = Math.floor((panelW - 4 - 3 - 2) / 2);
    items.slice(0, previewRows).forEach((it, i) => {
      const oldName = path.basename(it.path);
      // no stem yet: list the files being renamed, no arrow column
      if (!stem) {
        box.add(
          Box(
            { height: 1, flexDirection: "row", paddingLeft: 2, paddingRight: 2 },
            Text({ content: trunc(oldName, nameW * 2 + 3), fg: c.sidebarFgMuted }),
          ),
        );
        return;
      }
      const newName = names[i] ?? oldName;
      const changed = newName !== oldName;
      box.add(
        Box(
          { height: 1, flexDirection: "row", columnGap: 1, paddingLeft: 2, paddingRight: 2 },
          Text({ content: trunc(oldName, nameW), fg: c.sidebarFgMuted }),
          Text({ content: "→", fg: c.sidebarFgMuted }),
          Text({ content: trunc(newName, nameW), fg: changed ? c.accent : c.sidebarFgMuted }),
        ),
      );
    });
    if (items.length > previewRows) {
      box.add(
        Box(
          { height: 1, paddingLeft: 2 },
          Text({ content: `… ${items.length - previewRows} more`, fg: c.sidebarFgMuted }),
        ),
      );
    }
    if (!stem) setError("");
    else {
      const plan = planBulkRename(items, stem, style);
      setError(plan.ok ? "" : plan.error);
    }
  };

  const repaintStyles = (): void => {
    const c = ctx.colors();
    for (const s of STYLES) {
      const active = s === style;
      const chip = ctx.byId(`tfm-bulkrename-style-${s}`);
      if (chip) applySurface(chip, btnSurface(ctx.uiStyle(), c, active, c.sidebarBg));
      const label = ctx.byId(`tfm-bulkrename-style-label-${s}`);
      if (label) label.fg = active ? c.accent : c.sidebarFgMuted;
    }
  };

  const setStyle = (s: BulkRenameStyle): void => {
    style = s;
    repaintStyles();
    renderPreview();
  };

  const cycleStyle = (): void => {
    const i = STYLES.indexOf(style);
    setStyle(STYLES[(i + 1) % STYLES.length] ?? "plain");
  };

  // lifecycle (open flag, scrim removal, pointer restore, deferred focus)
  // lives in the shared panel factory
  const panel = makeFloatPanel<string[], void>(
    { floats: ctx.floats, byId: ctx.byId, uiStyle: ctx.uiStyle, colors: ctx.colors, setPointer: ctx.setPointer },
    {
      kind: "bulkrename",
      id: "tfm-bulkrename",
      surfaceId: "tfm-bulkrename-panel",
      blurId: "tfm-bulkrename-input",
      focusId: () => "tfm-bulkrename-input",
      pointer: "text",
      onClose: () => {
        items = [];
        value = "";
      },
      mount: (paths: string[]) => {
        if (!paths.length) return;
        items = paths.map((p) => ({ path: p }));
        value = "";
        style = "plain";
        panelW = bulkRenamePanelWidth(ctx.renderer().terminalWidth);
        previewRows = bulkRenameRows(ctx.renderer().terminalHeight);
        const c = ctx.colors();
        const inputW = panelW - 2 - 2 - LABEL_W - 1;
        openModalScrim(
          { rootAdd: ctx.rootAdd, stripSelectable: ctx.stripSelectable, uiStyle: ctx.uiStyle, colors: ctx.colors },
          { id: "tfm-bulkrename", zIndex: FLOAT_Z.bulkrename, panelWidth: panelW, onClose: () => close() },
          Box(
            { width: "100%", height: 1, flexDirection: "row", alignItems: "center", paddingLeft: 2, paddingRight: 1 },
            Text({ id: "tfm-bulkrename-title", content: `Rename ${items.length} items`, fg: c.accent }),
            Box({ flexGrow: 1 }),
            ctx.escHintBtn("tfm-bulkrename-esc", () => close()),
          ),
          Box({ width: "100%", height: 1 }, Text({ content: "\u00A0", fg: c.sidebarFgMuted })),
          Box(
            { width: "100%", height: 1, flexDirection: "row", alignItems: "center", paddingLeft: 2, columnGap: 1 },
            Text({ id: "tfm-bulkrename-label-name", content: "New name", width: LABEL_W, fg: c.sidebarFgMuted }),
            Input({
              id: "tfm-bulkrename-input",
              width: inputW,
              placeholder: "New name…",
              backgroundColor: c.accentBg,
              focusedBackgroundColor: c.accentBg,
              textColor: c.white,
            }),
          ),
          Box(
            { width: "100%", height: 1, flexDirection: "row", alignItems: "center", paddingLeft: 2, columnGap: 1 },
            Text({ id: "tfm-bulkrename-label-number", content: "Number", width: LABEL_W, fg: c.sidebarFgMuted }),
            ...STYLES.map((s) => chip(s)),
          ),
          Box({ width: "100%", height: 1 }, Text({ content: "\u00A0", fg: c.sidebarFgMuted })),
          Box(
            { width: "100%", height: 1, paddingLeft: 2 },
            Text({ id: "tfm-bulkrename-label-preview", content: "Preview", fg: c.sidebarFgMuted }),
          ),
          Box({ id: "tfm-bulkrename-preview", width: "100%", flexDirection: "column" }),
          Box(
            { width: "100%", height: 1, paddingLeft: 2, paddingRight: 2 },
            Text({ id: "tfm-bulkrename-error", content: EMPTY_ERROR, fg: c.ansi1 }),
          ),
          Box({ width: "100%", height: 1 }, Text({ content: "\u00A0", fg: c.sidebarFgMuted })),
          Box(
            { width: "100%", height: 1, flexDirection: "row", columnGap: 2, paddingLeft: 2, paddingRight: 2 },
            btn("tfm-bulkrename-cancel", "[ Cancel ]", c.white, () => close()),
            btn("tfm-bulkrename-ok", "[ Rename ]", c.accent, () => apply()),
          ),
        );
        const input = ctx.byId("tfm-bulkrename-input");
        if (typeof input?.on === "function") {
          input.on("input", () => {
            try {
              value = String(input.value ?? "");
            } catch {}
            renderPreview();
          });
        }
        ctx.stripSelectable();
        void Promise.resolve(ctx.drainIconQueue()).catch(() => {});
        setError("");
        repaintStyles();
        renderPreview();
      },
    },
  );

  const close = (): void => {
    panel.close();
  };

  const apply = (): void => {
    const plan = planBulkRename(items, value, style);
    if (!plan.ok) {
      setError(plan.error);
      return;
    }
    close();
    void ctx.performBulkRename(plan.pairs);
  };

  const handleKey = (ev: { name?: string }): boolean => {
    if (ev.name === "escape") close();
    else if (ev.name === "return") apply();
    else if (ev.name === "tab") cycleStyle();
    // everything else (typing) reaches the focused Input natively; the keymap
    // swallows the event around us either way (same rule as pick/prompt)
    return true;
  };

  // pointer only — no hover paint by design (textButton default)
  const btn = (id: string, label: string, fg: string, onPick: () => void): SlotElement =>
    textButton({ id, label, fg, onPick, setPointer: ctx.setPointer });

  const chip = (s: BulkRenameStyle): SlotElement =>
    Box(
      {
        id: `tfm-bulkrename-style-${s}`,
        height: 1,
        paddingLeft: 1,
        paddingRight: 1,
        onMouseDown: (ev: MouseEvent) => {
          try {
            ev.stopPropagation?.();
          } catch {}
          setStyle(s);
        },
        // pointer only — the chips repaint through setStyle, not hover
        ...pointerOnly(ctx.setPointer),
      },
      Text({ id: `tfm-bulkrename-style-label-${s}`, content: STYLE_LABELS[s], fg: ctx.colors().white }),
    );

  const open = (paths: string[]): void => {
    if (!paths.length) return;
    panel.open(paths);
  };

  // theme-switch repaint while open: panel + input + title + error by id,
  // chips + preview through their live renderers. No rebuild — the typed
  // value + style + focus survive (the Input node itself is untouched).
  const repaint = (): void => {
    if (!panel.isOpen()) return;
    const c = ctx.colors();
    try {
      const panel = ctx.byId("tfm-bulkrename-panel");
      if (panel) applySurface(panel, floatSurface(ctx.uiStyle(), c, c.sidebarBg));
    } catch {}
    try {
      const input = ctx.byId("tfm-bulkrename-input");
      if (input) {
        input.backgroundColor = c.accentBg;
        input.focusedBackgroundColor = c.accentBg;
        input.textColor = c.white;
      }
    } catch {}
    try {
      const title = ctx.byId("tfm-bulkrename-title");
      if (title) title.fg = c.accent;
    } catch {}
    for (const id of ["tfm-bulkrename-label-name", "tfm-bulkrename-label-number", "tfm-bulkrename-label-preview"]) {
      try {
        const label = ctx.byId(id);
        if (label) label.fg = c.sidebarFgMuted;
      } catch {}
    }
    try {
      // unconditional: an empty error must still pick up the new ansi1, or
      // the next invalid submit paints its message in the old palette
      const err = ctx.byId("tfm-bulkrename-error");
      if (err) err.fg = c.ansi1;
    } catch {}
    // button labels carry baked fg (no ids on the inner Text) — repaint
    // like prompt; the buttons are pointer-only (no baked surface)
    for (const [id, fg] of [
      ["tfm-bulkrename-cancel", c.white],
      ["tfm-bulkrename-ok", c.accent],
    ] as const) {
      try {
        const label = ctx.byId(id)?.getChildren?.()?.[0];
        if (label) label.fg = fg;
      } catch {}
    }
    try {
      repaintEscHint(ctx.byId, ctx.uiStyle, c, "tfm-bulkrename-esc");
    } catch {}
    try {
      repaintStyles();
    } catch {}
    try {
      renderPreview();
    } catch {}
  };

  return {
    open,
    close,
    apply,
    handleKey,
    isOpen: (): boolean => panel.isOpen(),
    repaint,
    // test seam: drive the input without native key events
    setValue: (v: string): void => {
      try {
        const input = ctx.byId("tfm-bulkrename-input");
        if (input) input.value = v;
      } catch {}
      value = v;
      renderPreview();
    },
  };
};
