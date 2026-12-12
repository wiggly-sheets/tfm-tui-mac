// --- Generic filter-list overlay: the api.ui.pick primitive. A centered
// floating panel with a filter Input + live-narrowed rows (mouse hover/click,
// up/down/enter/esc). Renderer-free core except the widget shell: fuzzy
// matching is pure (tested), rows are text-only (no icon slots, so no scrim
// or drain participation). The palette plugin opens this over api.commands();
// any future plugin gets fuzzy lists over arbitrary items for free.
// Widget-extraction seam (see ui-dialogs.ts): all live deps arrive via ctx. ---

import { Box, type CliRenderer, Input, Text } from "@opentui/core";
import { applySurface, floatSurface, repaintEscHint } from "./style";
import { makeFloatPanel } from "./float-panel";
import { openModalScrim } from "./ui-dialogs";
import { advanceCursor, invokeIsolated } from "../lib/uiutil";
import type { Theme } from "../config/config";
import type { UiStyle } from "../config/config-schema";
import { FLOAT_Z, type Floats } from "./floats";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import type { SlotElement } from "./ui-slots";

export type PickItem = {
  label: string;
  hint?: string;
  run: () => void;
};

type PickCtx = {
  renderer(): CliRenderer;
  byId(id: string): MaybeNode;
  rootAdd(node: unknown): void;
  destroyChildren(node: unknown): void;
  stripSelectable(): void;
  colors(): Theme;
  uiStyle(): UiStyle;
  floats: Floats;
  // shared close-X widget (icon slot); mirrors prompt/props
  escHintBtn(id: string, onClose: () => void): SlotElement;
  drainIconQueue(): unknown;
  // live item source — read fresh on every open so remaps and plugin
  // contributions apply without rebuilds
  commands(): PickItem[];
  // runtime isolation for plugin-contributed items
  onError(err: unknown): void;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

// subsequence score, case-insensitive; lower = better. Null when query is
// not a subsequence of text. Prefix matches beat word starts beat gappy
// matches; empty query matches everything at zero (stable order kept).
export const fuzzyScore = (query: string, text: string): number | null => {
  if (!query) return 0;
  const q = query.toLowerCase();
  const lower = text.toLowerCase();
  let score = 0;
  let ti = 0;
  for (const ch of q) {
    const i = lower.indexOf(ch, ti);
    if (i < 0) return null;
    score += i - ti; // skipped chars = gaps
    if (i === ti && ti > 0) score -= 1; // adjacency bonus
    ti = i + 1;
  }
  // full-query prefix only: a first-char-at-0 partial ("qu-ickly" for "quit")
  // must not outrank a contiguous mid-string match
  if (lower.startsWith(q)) score -= 10; // prefix bonus
  return score;
};

export const filterItems = (items: PickItem[], query: string): PickItem[] => {
  if (!query) return [...items];
  return items
    .map((item) => ({ item, score: fuzzyScore(query, item.label) }))
    .filter((e): e is { item: PickItem; score: number } => e.score !== null)
    .sort((a, b) => a.score - b.score)
    .map((e) => e.item);
};

const PANEL_W = 60;
const MAX_ROWS = 12;
// The panel is a fixed 60 columns on roomy terminals, but a narrow one must
// not overflow: clamp to termW - 2 (the rows ellipsize/clip inside).
export const pickPanelWidth = (termW: number): number => Math.max(20, Math.min(PANEL_W, termW - 2));
// list rows that fit the terminal (title + input + panel padding = 8 rows)
export const pickRows = (termH: number): number => Math.max(1, Math.min(MAX_ROWS, termH - 8));

export const makePick = (ctx: PickCtx) => {
  let items: PickItem[] = [];
  let title = "";
  let query = "";
  let idx = -1;
  let results: PickItem[] = [];
  let maxRows = MAX_ROWS;

  // lifecycle (open flag, scrim removal, pointer restore, deferred focus)
  // lives in the shared panel factory
  const panel = makeFloatPanel<{ title: string; items?: PickItem[]; placeholder?: string }, void>(
    { floats: ctx.floats, byId: ctx.byId, uiStyle: ctx.uiStyle, colors: ctx.colors, setPointer: ctx.setPointer },
    {
      kind: "pick",
      id: "tfm-pick",
      surfaceId: "tfm-pick-panel",
      blurId: "tfm-pick-input",
      focusId: () => "tfm-pick-input",
      onClose: () => {
        query = "";
        idx = -1;
        results = [];
      },
      mount: (opts) => {
        title = opts.title;
        items = opts.items ?? ctx.commands();
        query = "";
        idx = -1;
        const colors = ctx.colors();
        const panelW = pickPanelWidth(ctx.renderer().terminalWidth);
        maxRows = pickRows(ctx.renderer().terminalHeight);
        openModalScrim(
          { rootAdd: ctx.rootAdd, stripSelectable: ctx.stripSelectable, uiStyle: ctx.uiStyle, colors: ctx.colors },
          { id: "tfm-pick", zIndex: FLOAT_Z.pick, panelWidth: panelW, onClose: () => close() },
          Box(
            { width: "100%", height: 1, flexDirection: "row", alignItems: "center", paddingLeft: 2, paddingRight: 1 },
            Text({ id: "tfm-pick-title", content: title, fg: colors.accent }),
            Box({ flexGrow: 1 }),
            ctx.escHintBtn("tfm-pick-close", () => close()),
          ),
          Box(
            { width: "100%", paddingLeft: 2, paddingRight: 2, paddingTop: 1 },
            Input({
              id: "tfm-pick-input",
              width: panelW - 6,
              placeholder: opts.placeholder ?? "Type a command…",
              backgroundColor: colors.accentBg,
              focusedBackgroundColor: colors.accentBg,
              textColor: colors.white,
            }),
          ),
          Box({ id: "tfm-pick-list", width: "100%", flexDirection: "column", paddingTop: 1 }),
        );
        void Promise.resolve(ctx.drainIconQueue()).catch(() => {});
        const input = ctx.byId("tfm-pick-input");
        if (typeof input?.on === "function") {
          input.on("input", () => {
            try {
              query = String(input.value ?? "");
            } catch {}
            idx = 0;
            renderList();
          });
        }
        renderList();
      },
    },
  );

  const close = (): void => {
    panel.close();
  };

  const renderList = (): void => {
    const list = ctx.byId("tfm-pick-list");
    if (!list) return;
    const colors = ctx.colors();
    results = filterItems(items, query).slice(0, maxRows);
    if (idx >= results.length) idx = results.length - 1;
    ctx.destroyChildren(list);
    if (!results.length) {
      list.add(
        Box(
          { width: "100%", height: 1, paddingLeft: 2, paddingRight: 1 },
          Text({ content: "No matching items", fg: colors.sidebarFgMuted }),
        ),
      );
      return;
    }
    results.forEach((item, i) => {
      const active = i === idx;
      list.add(
        Box(
          {
            id: `tfm-pick-row-${i}`,
            width: "100%",
            height: 1,
            flexDirection: "row",
            columnGap: 1,
            paddingLeft: 2,
            paddingRight: 1,
            backgroundColor: active ? colors.accentBg : undefined,
            onMouseDown: () => activate(i),
            onMouseMove: () => {
              ctx.setPointer("pointer");
              if (idx !== i) {
                idx = i;
                renderList();
              }
            },
          },
          Text({ content: item.label, fg: colors.white }),
          Box({ flexGrow: 1 }),
          ...(item.hint ? [Text({ content: `${item.hint} `, fg: colors.sidebarFgMuted })] : []),
        ),
      );
    });
  };

  const move = (delta: number): void => {
    if (!results.length) return;
    // idx -1 = no cursor yet: down fills the first row, up the last
    idx = advanceCursor(idx, delta, results.length);
    renderList();
  };

  const activate = (i = idx): void => {
    if (i < 0) return;
    const item = results[i];
    if (!item) return;
    close();
    // invokeIsolated: items may be async (typed sync) — sync try/catch alone
    // would leave rejections unhandled and unreported.
    invokeIsolated(
      () => item.run(),
      (err) => ctx.onError(err),
    );
  };

  const handleKey = (ev: { name?: string }): boolean => {
    if (ev.name === "escape") close();
    else if (ev.name === "up") move(-1);
    else if (ev.name === "down") move(1);
    else if (ev.name === "return") activate();
    // everything else (typing) reaches the focused Input natively — the
    // keymap swallows the event around us either way
    return true;
  };

  // theme-switch repaint while open: panel + input + title by id plus a
  // list rebuild (live colors, same query/idx — the Input node itself is
  // untouched, so focus and typed text survive). No-op when closed.
  const repaint = (): void => {
    if (!panel.isOpen()) return;
    const c = ctx.colors();
    try {
      const panel = ctx.byId("tfm-pick-panel");
      if (panel) applySurface(panel, floatSurface(ctx.uiStyle(), c, c.sidebarBg));
    } catch {}
    try {
      const input = ctx.byId("tfm-pick-input");
      if (input) {
        input.backgroundColor = c.accentBg;
        input.focusedBackgroundColor = c.accentBg;
        input.textColor = c.white;
      }
    } catch {}
    try {
      const title = ctx.byId("tfm-pick-title");
      if (title) title.fg = c.accent;
    } catch {}
    try {
      repaintEscHint(ctx.byId, ctx.uiStyle, c, "tfm-pick-close");
    } catch {}
    try {
      renderList();
    } catch {}
  };

  const open = (opts: { title: string; items?: PickItem[]; placeholder?: string }): void => {
    void panel.open(opts);
  };

  return {
    open,
    close,
    move,
    activate,
    handleKey,
    isOpen: (): boolean => panel.isOpen(),
    repaint,
    // test seam: drive the filter without Input events
    setFilter: (q: string): void => {
      query = q;
      idx = -1;
      renderList();
    },
  };
};
