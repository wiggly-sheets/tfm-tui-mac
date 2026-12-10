import { Box, type MouseEvent, RGBA, Text } from "@opentui/core";
import type { VChild } from "@opentui/core";
import path from "node:path";
import { applySurface, btnSurface, dividerRow, fit, floatSurface, type UiStyle } from "./style";
import type { Theme } from "../config/config";
import { FLOAT_Z, type Floats } from "./floats";
import { makeFloatPanel } from "./float-panel";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import { textButton, type SlotElement } from "./ui-slots";
import type { ConflictChoice } from "../lib/file-op-types";

export type { ConflictChoice };

// --- Shared skeleton for the centered floating dialogs (conflict / props /
// yesno): full-screen dimmed scrim + a chrome panel that swallows clicks,
// teardown is one scrim removal. Callers supply id/zIndex/width and build
// their panel rows fresh (they close over live state). Theme and renderer
// access arrive through ctx. ---

type DialogsCtx = {
  byId(id: string): MaybeNode;
  rootAdd(node: unknown): void;
  stripSelectable(): void;
  termH(): number;
  // live terminal width: fixed-width modals clamp to termW-2 on narrow terminals.
  termW(): number;
  uiStyle(): UiStyle;
  colors(): Theme;
  // skeleton baseline for ANY future dialog: the context menu floats above
  // every modal, so a scrim must never come up under an open menu. The real
  // dismiss-others policy lives in ./floats (modal open clears the desktop);
  // conflict/yesno/props route their opens through floats — this call is the
  // safety net for dialogs that don't.
  closeFileMenu(): void;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

// The modal-scrim skeleton every floating panel opens with (pick/prompt/
// bulk-rename/esc-menu): absolute scrim + floatSurface panel that stops click
// propagation so an inside click never dismisses. Deps arrive directly (same
// seam as the widgets' ctx) — no ctx-type plumbing. ids must stay byte-
// identical (rethemeChrome repaints them by id).
export const makeModalScrim = (
  deps: {
    uiStyle: () => UiStyle;
    colors: () => Theme;
  },
  opts: {
    id: string;
    zIndex: number;
    panelWidth: number;
    onClose: () => void;
    // vertical placement: absent centers via flexbox; paddingTop keeps the
    // classic top-offset dialogs (conflict/yesno/props) exactly where they were
    placement?: { paddingTop: number };
    // extra panel mousedown (esc-menu's capture cancel) — runs after the
    // stopPropagation, so the scrim handler never sees it
    panelMouseDown?: (ev: MouseEvent) => void;
  },
  ...children: VChild[]
): unknown =>
  Box(
    {
      id: opts.id,
      position: "absolute",
      left: 0,
      top: 0,
      width: "100%",
      height: "100%",
      alignItems: "center",
      ...(opts.placement ? { paddingTop: opts.placement.paddingTop } : { justifyContent: "center" }),
      zIndex: opts.zIndex,
      backgroundColor: RGBA.fromInts(0, 0, 0, 150),
      onMouseDown: () => opts.onClose(),
    },
    Box(
      {
        id: `${opts.id}-panel`,
        width: opts.panelWidth,
        ...floatSurface(deps.uiStyle(), deps.colors(), deps.colors().sidebarBg),
        paddingTop: 1,
        paddingBottom: 1,
        flexDirection: "column",
        onMouseDown: (ev: MouseEvent) => {
          try {
            ev.stopPropagation?.();
          } catch {}
          opts.panelMouseDown?.(ev);
        },
      },
      ...children,
    ),
  );

// Mount a centered modal panel: the shared skeleton plus the two root steps
// every caller needs (drop selectable chrome, add the scrim to the root).
export const openModalScrim = (
  deps: { rootAdd(node: unknown): void; stripSelectable(): void; uiStyle(): UiStyle; colors(): Theme },
  opts: { id: string; zIndex: number; panelWidth: number; onClose: () => void; placement?: { paddingTop: number } },
  ...children: VChild[]
): void => {
  deps.rootAdd(makeModalScrim({ uiStyle: deps.uiStyle, colors: deps.colors }, opts, ...children));
  deps.stripSelectable();
};

export const makeDialogs = (ctx: DialogsCtx) => {
  const openDialog = (opts: {
    id: string;
    zIndex: number;
    width: number;
    paddingDiv?: number; // vertical centering divisor: terminalHeight / this (3, props uses 4)
    rows: () => SlotElement[];
    onClose: () => void;
  }): void => {
    ctx.closeFileMenu();
    // a fixed-width panel must never overflow a narrow terminal (min 28 keeps
    // the title + button row readable)
    const width = Math.max(28, Math.min(opts.width, ctx.termW() - 2));
    openModalScrim(
      { rootAdd: ctx.rootAdd, stripSelectable: ctx.stripSelectable, uiStyle: ctx.uiStyle, colors: ctx.colors },
      {
        id: opts.id,
        zIndex: opts.zIndex,
        panelWidth: width,
        onClose: opts.onClose,
        placement: { paddingTop: Math.max(2, Math.round(ctx.termH() / (opts.paddingDiv ?? 3))) },
      },
      ...opts.rows(),
    );
  };

  const closeDialog = (id: string): void => {
    const scrim = ctx.byId(id);
    scrim?.parent?.remove(scrim);
  };

  // Hover button for conflict + yes/no dialogs. Paint stays here: hover
  // repaints by id with the LIVE theme (same surface keyboard cursor uses).
  const dialogBtn = (id: string, label: string, fg: string, onPick: () => void): ReturnType<typeof Box> =>
    textButton({
      id,
      label,
      fg,
      onPick,
      surface: btnSurface(ctx.uiStyle(), ctx.colors(), false, ctx.colors().sidebarBg),
      paint: (on) => {
        const n = ctx.byId(id);
        if (n) applySurface(n, btnSurface(ctx.uiStyle(), ctx.colors(), on, ctx.colors().sidebarBg));
      },
      setPointer: ctx.setPointer,
    });

  return { openDialog, closeDialog, dialogBtn };
};

// --- Override/conflict prompt ("Replace …?") for transfer/rename collisions ---
// State + promise plumbing live here; when the choice should apply to the
// whole remaining batch ("…all") the policy is remembered until resetPolicy.

type ConflictCtx = {
  colors(): Theme;
  uiStyle(): UiStyle;
  byId(id: string): MaybeNode;
  drainIconQueue(): void | Promise<void>;
  // live terminal width: fixed-width modals clamp to termW-2 on narrow screens
  termW(): number;
  // open/close orchestration + the dismiss-others policy live in ./floats
  floats: Floats;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

export const makeConflict = (dialogs: ReturnType<typeof makeDialogs>, ctx: ConflictCtx) => {
  const { openDialog, dialogBtn } = dialogs;

  const CONFLICT_W = 48;
  let conflictPolicy: ConflictChoice | null = null;
  let conflictResolveFn: ((c: ConflictChoice) => void) | null = null;
  // keyboard cursor over the three primary choices (the "…all" row stays
  // mouse-only). Skip is the default so a stray Enter never replaces; esc
  // always means skip.
  const CONFLICT_CHOICES: ConflictChoice[] = ["replace", "keepBoth", "skip"];
  let conflictFocus = 2;

  // paint the keyboard cursor with the same surface dialogBtn's hover uses
  const paintFocus = (): void => {
    for (let i = 0; i < CONFLICT_CHOICES.length; i++) {
      try {
        const btn = ctx.byId(`tfm-conflict-b${i}`);
        if (btn)
          applySurface(btn, btnSurface(ctx.uiStyle(), ctx.colors(), i === conflictFocus, ctx.colors().sidebarBg));
      } catch {}
    }
  };

  // ←/→ (the router's moveLeft/Right) move the cursor; openSelected activates.
  const moveFocus = (delta: number): void => {
    if (!panel.isOpen()) return;
    conflictFocus = (conflictFocus + delta + CONFLICT_CHOICES.length) % CONFLICT_CHOICES.length;
    paintFocus();
  };
  const submit = (): void => {
    if (!panel.isOpen()) return;
    closeConflict(CONFLICT_CHOICES[conflictFocus] ?? "skip");
  };

  const closeConflict = (c: ConflictChoice): void => {
    const r = conflictResolveFn;
    conflictResolveFn = null;
    r?.(c);
    panel.close();
  };

  type ConflictOpen = { destPath: string; remaining: number; resolve: (choice: ConflictChoice) => void };

  // lifecycle (open flag, scrim removal, pointer restore) lives in the shared
  // panel factory; a floats-initiated close (policy dismissal / replace)
  // settles the pending prompt as "skip" instead of leaving the awaiter hanging
  const panel = makeFloatPanel<ConflictOpen, void>(
    { floats: ctx.floats, byId: ctx.byId, uiStyle: ctx.uiStyle, colors: ctx.colors, setPointer: ctx.setPointer },
    {
      kind: "conflict",
      id: "tfm-conflict",
      surfaceId: "tfm-conflict-panel",
      onClose: () => {
        const r = conflictResolveFn;
        conflictResolveFn = null;
        r?.("skip");
      },
      mount: ({ destPath, remaining, resolve }) => {
        conflictFocus = 2;
        conflictResolveFn = resolve;
        const c = ctx.colors();
        const W = Math.max(28, Math.min(CONFLICT_W, ctx.termW() - 2));
        const name = path.basename(destPath);
        const parentName = path.basename(path.dirname(destPath)) || "/";
        let bseq = 0;
        const mkBtn = (label: string, onPick: () => void): ReturnType<typeof Box> =>
          dialogBtn(`tfm-conflict-b${bseq++}`, label, c.white, onPick);
        const pick = (choice: ConflictChoice, all?: ConflictChoice) => {
          if (all) conflictPolicy = all;
          closeConflict(choice);
        };
        // hard-sliced names used to truncate silently — same-prefix files in
        // one folder were indistinguishable at the exact moment of choice
        const ellipsize = (s: string, max: number): string => fit(s, max);
        const locationLine = ` an item called "${name}" already exists in ${parentName}`;
        const rows: ReturnType<typeof Box>[] = [
          Box(
            { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
            Text({ id: "tfm-conflict-title", content: ` Replace "${ellipsize(name, W - 14)}"?`, fg: c.accent }),
          ),
          Box(
            { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
            Text({ id: "tfm-conflict-div", content: ` ${dividerRow("~", W)}`, fg: c.divider }),
          ),
          Box(
            { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
            Text({
              id: "tfm-conflict-loc",
              content: ellipsize(locationLine, W - 1),
              fg: c.sidebarFgMuted,
            }),
          ),
          Box({ height: 1 }),
          Box(
            { width: "100%", height: 1, flexDirection: "row", columnGap: 1, paddingLeft: 1, paddingRight: 1 },
            mkBtn("[ Replace ]", () => pick("replace")),
            mkBtn("[ Keep both ]", () => pick("keepBoth")),
            mkBtn("[ Skip ]", () => pick("skip")),
          ),
        ];
        if (remaining > 0) {
          rows.push(
            Box({ height: 1 }),
            Box(
              { width: "100%", height: 1, flexDirection: "row", columnGap: 1, paddingLeft: 1, paddingRight: 1 },
              mkBtn("[ Replace all ]", () => pick("replace", "replace")),
              mkBtn("[ Keep both all ]", () => pick("keepBoth", "keepBoth")),
              mkBtn("[ Skip rest ]", () => pick("skip", "skip")),
            ),
          );
        }
        openDialog({
          id: "tfm-conflict",
          zIndex: FLOAT_Z.conflict,
          width: W,
          rows: () => rows,
          onClose: () => closeConflict("skip"),
        });
        void ctx.drainIconQueue();

        queueMicrotask(paintFocus);
      },
    },
  );

  const promptConflict = (destPath: string, remaining: number): Promise<ConflictChoice> =>
    new Promise<ConflictChoice>((resolve) => {
      // floats.open (inside the factory) dismisses every other floating layer
      // (menu, props, …) — the prompt must be the only thing on screen
      panel.open({ destPath, remaining, resolve });
    });

  // theme-switch repaint while open: panel + texts by id, buttons back to
  // rest (hover repaints live on the next mouse move). No rebuild — the
  // pending promise + remembered policy survive.
  const repaintConflict = (): void => {
    panel.repaint(() => {
      const c = ctx.colors();
      const setFg = (id: string, fg: string): void => {
        try {
          const n = ctx.byId(id);
          if (n) n.fg = fg;
        } catch {}
      };
      setFg("tfm-conflict-title", c.accent);
      setFg("tfm-conflict-div", c.divider);
      setFg("tfm-conflict-loc", c.sidebarFgMuted);
      // 3 buttons, 6 with the …all row — loop the id space, skip the missing
      for (let i = 0; i < 8; i++) {
        try {
          const btn = ctx.byId(`tfm-conflict-b${i}`);
          if (!btn) continue;
          applySurface(btn, btnSurface(ctx.uiStyle(), c, false, c.sidebarBg));
          const label = btn.getChildren?.()?.[0];
          if (label) label.fg = c.white;
        } catch {}
      }
      // the keyboard cursor survives the repaint (mouse hover repaints live)
      paintFocus();
    });
  };

  return {
    promptConflict,
    closeConflict,
    isOpen: (): boolean => panel.isOpen(),
    repaint: repaintConflict,
    moveFocus,
    submit,
    policy: (): ConflictChoice | null => conflictPolicy,
    resetPolicy: (): void => {
      conflictPolicy = null;
    },
  };
};

// --- Floating Yes/No confirmation ("Empty Trash?", "Permanently delete …?").
// State lives here; the trash-bound wrappers (confirmEmptyTrash /
// confirmDeleteForever) live in ./trashops. ---

type YesNoCtx = {
  colors(): Theme;
  uiStyle(): UiStyle;
  byId(id: string): MaybeNode;
  // live terminal width: fixed-width modals clamp to termW-2 on narrow screens
  termW(): number;
  // NO readiness gate: a dialog mounts on the renderer root, which exists for
  // the renderer's whole life. The old `canOpen: () => !!renderer.resolution`
  // wiring only became true once the terminal answered OpenTUI's pixel-size
  // query — never on the Linux console or tmux, where Empty Trash / Delete
  // Forever then silently no-op'd. makeConflict opens ungated for the same
  // reason; callers reach confirm() only after boot (keymap/menu).
  //
  // open/close orchestration + the dismiss-others policy live in ./floats
  floats: Floats;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

const YESNO_W = 48;

// word-wrap a confirm message into at most two panel lines (the old single
// slice cut "This cannot be undone." off every delete prompt). Pure + exported
// for tests. Budget = panel minus side padding and the leading-space indent.
export const wrapYesNoMessage = (message: string, width: number = YESNO_W): string[] => {
  const budget = width - 3;
  const words = message.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if (w.length > budget) {
      if (cur) lines.push(cur);
      // hard-slice space-less runs (never a silent cut — ellipsis marks it)
      let rest = w;
      while (rest.length > budget) {
        lines.push(`${rest.slice(0, budget - 1)}…`);
        rest = rest.slice(budget - 1);
        if (lines.length === 2) {
          lines[1] = `${`${lines[1]}`.slice(0, budget - 1)}…`;
          return lines;
        }
      }
      cur = rest;
      continue;
    }
    const next = cur ? `${cur} ${w}` : w;
    if (next.length <= budget) cur = next;
    else {
      lines.push(cur);
      cur = w;
      if (lines.length === 2) {
        lines[1] = `${`${lines[1]}`.slice(0, budget - 1)}…`;
        return lines;
      }
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > 2) {
    const folded = lines.slice(1).join(" ");
    const first = lines[0] ?? "";
    return [first, folded.length > budget ? `${folded.slice(0, budget - 1)}…` : folded];
  }
  return lines.length ? lines : [""];
};

export const makeYesNo = (dialogs: ReturnType<typeof makeDialogs>, ctx: YesNoCtx) => {
  const { openDialog, dialogBtn } = dialogs;

  // danger flag of the pending confirm (drives the message fg on repaint)
  let lastDanger = false;
  // keyboard cursor over the two buttons (0 = No, 1 = Yes label). Defaults to
  // No so an accidental Enter never confirms a destructive op.
  let focusIdx = 0;
  let pendingYes: (() => void) | null = null;

  type YesNoOpen = { message: string; yesLabel: string; onYes: () => void; danger: boolean };

  // lifecycle (open flag, scrim removal, pointer restore) lives in the shared
  // panel factory; the teardown drops the pending confirm
  const panel = makeFloatPanel<YesNoOpen, void>(
    { floats: ctx.floats, byId: ctx.byId, uiStyle: ctx.uiStyle, colors: ctx.colors, setPointer: ctx.setPointer },
    {
      kind: "yesno",
      id: "tfm-yesno",
      surfaceId: "tfm-yesno-panel",
      onClose: () => {
        pendingYes = null;
      },
      mount: ({ message, yesLabel, onYes, danger }) => {
        focusIdx = 0;
        pendingYes = onYes;
        lastDanger = danger;
        const c = ctx.colors();
        const yesFg = danger ? c.ansi1 : c.accent;
        const W = Math.max(28, Math.min(YESNO_W, ctx.termW() - 2));
        let bseq = 0;
        const mkBtn = (label: string, fg: string, onPick: () => void): ReturnType<typeof Box> =>
          dialogBtn(`tfm-yesno-b${bseq++}`, label, fg, onPick);
        const msgLines = wrapYesNoMessage(message, W - 2);
        openDialog({
          id: "tfm-yesno",
          zIndex: FLOAT_Z.yesno,
          width: W,
          rows: () => [
            Box(
              { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
              Text({ id: "tfm-yesno-msg", content: ` ${msgLines[0] ?? ""}`, fg: yesFg }),
            ),
            ...(msgLines.length > 1
              ? [
                  Box(
                    { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
                    Text({ id: "tfm-yesno-msg2", content: ` ${msgLines[1] ?? ""}`, fg: yesFg }),
                  ),
                ]
              : []),
            Box(
              { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
              Text({ id: "tfm-yesno-div", content: ` ${dividerRow("~", W)}`, fg: c.divider }),
            ),
            Box({ height: 1 }),
            Box(
              { width: "100%", height: 1, flexDirection: "row", columnGap: 1, paddingLeft: 1, paddingRight: 1 },
              mkBtn("[ No ]", c.white, () => close()),
              mkBtn(`[ ${yesLabel} ]`, yesFg, () => {
                close();
                onYes();
              }),
            ),
          ],
          onClose: () => close(),
        });
      },
    },
  );

  const close = (): void => {
    panel.close();
  };

  // keyboard cursor paint — same surface dialogBtn's hover uses, by id
  const paintFocus = (): void => {
    const c = ctx.colors();
    for (let i = 0; i < 2; i++) {
      try {
        const node = ctx.byId(`tfm-yesno-b${i}`);
        if (node) applySurface(node, btnSurface(ctx.uiStyle(), c, i === focusIdx, c.sidebarBg));
      } catch {}
    }
  };

  // arrows move the cursor between No/Yes; submit activates the focused one.
  // Focus defaults to No so a stray Enter never confirms a destructive op.
  const moveFocus = (delta: number): void => {
    if (!panel.isOpen()) return;
    focusIdx = (focusIdx + delta + 2) % 2;
    paintFocus();
  };

  const submit = (): void => {
    if (!panel.isOpen()) return;
    if (focusIdx === 1) {
      const cb = pendingYes;
      close();
      cb?.();
    } else {
      close();
    }
  };

  const confirm = (message: string, yesLabel: string, onYes: () => void, danger = false): boolean => {
    // one confirm at a time: a second request is refused, never stacked
    if (panel.isOpen()) return false;
    panel.open({ message, yesLabel, onYes, danger });
    return true;
  };

  // theme-switch repaint while open: panel + texts by id, buttons through
  // the live focus paint. No rebuild — the pending confirm + cursor survive.
  const repaintYesNo = (): void => {
    panel.repaint(() => {
      const c = ctx.colors();
      for (const id of ["tfm-yesno-msg", "tfm-yesno-msg2"]) {
        try {
          const msg = ctx.byId(id);
          if (msg) msg.fg = lastDanger ? c.ansi1 : c.accent;
        } catch {}
      }
      try {
        const div = ctx.byId("tfm-yesno-div");
        if (div) div.fg = c.divider;
      } catch {}
      try {
        paintFocus();
      } catch {}
      // button labels carry baked fg (no ids) — repaint them like conflict
      for (let i = 0; i < 2; i++) {
        try {
          const label = ctx.byId(`tfm-yesno-b${i}`)?.getChildren?.()?.[0];
          if (label) label.fg = i === 0 ? c.white : lastDanger ? c.ansi1 : c.accent;
        } catch {}
      }
    });
  };

  return { confirm, close, isOpen: (): boolean => panel.isOpen(), repaint: repaintYesNo, moveFocus, submit };
};
