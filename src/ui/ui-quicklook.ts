import { Box, ScrollBoxRenderable, Text } from "@opentui/core";
import { FLOAT_Z, type Floats } from "./floats";
import { makeFloatPanel } from "./float-panel";
import { makeModalScrim } from "./ui-dialogs";
import { repaintEscHint } from "./style";
import type { Theme } from "../config/config";
import type { UiStyle } from "../config/config-schema";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import type { SlotElement } from "./ui-slots";

// --- Quick Look: a floating, NON-MODAL preview overlay (macOS space-bar Quick
// Look) that shows the current selection when the preview pane and the info
// sidebar are both hidden. The CONTENT is not rendered here: the preview
// module owns it and registers a renderer on its quicklook session,
// so the pane and the float paint the same thing through one implementation.
//
// Keys while open: esc (or the toggle bind) closes, up/down/… scroll the
// content. Everything else falls through to the app on purpose — that is what
// non-modal means here. ---

export type QuicklookGeometry = { w: number; h: number };
export type QuicklookRenderer = (target: MaybeNode, geo: QuicklookGeometry) => void;

// Factory: each session owns its renderer slot + live instance, so multiple
// (test harness, hot reload) instances no longer clobber a module global.
// Wiring builds ONE session and injects it into both the preview (renderer
// side) and the keymap quicklook widget.
export type QuicklookSession = {
  setRenderer(fn: QuicklookRenderer | null): void;
  refresh(): void;
  makeQuicklook(ctx: QuicklookCtx): Quicklook;
};

const ID = "tfm-quicklook";
export const BODY_ID = "tfm-quicklook-body";
const REFRESH_MS = 60;
const ROW_OVERHEAD = 6;

export type Quicklook = {
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  refresh(): void;
  /** theme-switch repaint while open: panel surface + title + body re-render */
  repaint(): void;
  /** scroll the rendered body by `lines` (negative = up) */
  scroll(lines: number): void;
  /** scroll by roughly one viewport (dir -1 = up) */
  page(dir: -1 | 1): void;
};

type QuicklookCtx = {
  byId(id: string): MaybeNode;
  rootAdd(node: unknown): void;
  stripSelectable(): void;
  colors(): Theme;
  uiStyle(): UiStyle;
  floats: Floats;
  termW(): number;
  termH(): number;
  previewWidth(): number;
  escHintBtn(id: string, onClose: () => void): SlotElement;
  drainIconQueue(): void | Promise<void>;
  // injectable for headless tests (absent = the real 60ms debounce)
  schedule?(fn: () => void): void;
  setPointer(style: PointerStyle): void;
};

export const makeQuicklookSession = (): QuicklookSession => {
  let renderer: QuicklookRenderer | null = null;
  let live: Quicklook | null = null;

  const setRenderer = (fn: QuicklookRenderer | null): void => {
    // Reject a second renderer rather than silently orphaning the first:
    // a second registration is a wiring bug, and silently keeping the first
    // renderer would paint new content through the old closure. Clear with
    // setRenderer(null) first when a swap is intentional.
    if (fn && renderer) {
      throw new Error(
        "quicklookSession.setRenderer: renderer already registered; clear it with setRenderer(null) or use a fresh makeQuicklookSession()",
      );
    }
    renderer = fn;
  };

  const refresh = (): void => live?.refresh();

  const makeQuicklook = (ctx: QuicklookCtx): Quicklook => {
    // One session owns exactly one widget (production wires it once). A
    // second call with a new ctx is a wiring bug, not a rebind: fail loud
    // instead of silently keeping the first ctx.
    if (live) {
      throw new Error(
        "quicklookSession.makeQuicklook: session already has a live Quicklook; use a fresh makeQuicklookSession() instead of reusing one",
      );
    }
    let opened = false;

    const panelWidth = (): number => Math.max(24, Math.min(ctx.previewWidth() + 2, ctx.termW() - 4));
    const bodyRows = (): number => Math.max(4, ctx.termH() - ROW_OVERHEAD - 2);

    const bodyNode = (): MaybeNode => ctx.byId(BODY_ID);

    const render = (): void => {
      const body = bodyNode();
      if (!body || !renderer) return;
      renderer(body, { w: Math.max(8, panelWidth() - 2), h: bodyRows() + ROW_OVERHEAD });
    };

    let pending: ReturnType<typeof setTimeout> | null = null;
    const refreshFn = (): void => {
      if (!opened) return;
      if (ctx.schedule) {
        ctx.schedule(render);
        return;
      }
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => {
        pending = null;
        render();
      }, REFRESH_MS);
    };

    const panel = makeFloatPanel<void, void>(
      { floats: ctx.floats, byId: ctx.byId, uiStyle: ctx.uiStyle, colors: ctx.colors, setPointer: ctx.setPointer },
      {
        kind: "quicklook",
        id: ID,
        reopens: "ignore",
        onClose: () => {
          opened = false;
          if (pending) {
            clearTimeout(pending);
            pending = null;
          }
        },
        mount: () => {
          opened = true;
          const c = ctx.colors();
          const scrim = makeModalScrim(
            { uiStyle: ctx.uiStyle, colors: ctx.colors },
            { id: ID, zIndex: FLOAT_Z.quicklook, panelWidth: panelWidth(), onClose: () => close() },
            Box(
              { width: "100%", height: 1, flexDirection: "row", alignItems: "center", paddingLeft: 2, paddingRight: 1 },
              Text({ id: `${ID}-title`, content: "Quick Look", fg: c.accent }),
              Box({ flexGrow: 1 }),
              ctx.escHintBtn(`${ID}-esc`, () => close()),
            ),
            Box({ id: BODY_ID, width: "100%", height: bodyRows(), flexDirection: "column", marginTop: 1 }),
          );
          ctx.rootAdd(scrim);
          ctx.stripSelectable();
          void ctx.drainIconQueue();
          render();
        },
      },
    );

    const close = (): void => {
      panel.close();
    };

    const open = (): void => {
      if (opened) return;
      panel.open();
    };

    const SCROLLER_DEPTH_CAP = 64;
    const scroller = (node: MaybeNode): ScrollBoxRenderable | null => {
      let queue: MaybeNode[] = [node];
      let depth = 0;
      while (queue.length && depth < SCROLLER_DEPTH_CAP) {
        const next: MaybeNode[] = [];
        for (const k of queue) {
          for (const c of (k as { getChildren?: () => unknown[] })?.getChildren?.() ?? []) {
            if (c instanceof ScrollBoxRenderable) return c;
            next.push(c as MaybeNode);
          }
        }
        queue = next;
        depth++;
      }
      return null;
    };

    const scroll = (lines: number): void => {
      const sc = scroller(bodyNode());
      if (!sc) return;
      sc.scrollTop = Math.max(0, sc.scrollTop + lines);
    };

    const page = (dir: -1 | 1): void => scroll(dir * Math.max(1, bodyRows() - 2));

    const api: Quicklook = {
      open,
      close,
      toggle: () => (opened ? close() : open()),
      isOpen: () => opened,
      refresh: refreshFn,
      // theme-switch repaint (wiring/settings floatRepaints): panel surface
      // via the shared repaint, then title fg + a synchronous body re-render
      // (render() directly, not the debounced refreshFn)
      repaint: () =>
        panel.repaint(() => {
          const c = ctx.colors();
          try {
            const t = ctx.byId(`${ID}-title`);
            if (t) t.fg = c.accent;
          } catch {}
          try {
            repaintEscHint(ctx.byId, ctx.uiStyle, c, `${ID}-esc`);
          } catch {}
          try {
            render();
          } catch {}
        }),
      scroll,
      page,
    };
    live = api;
    return api;
  };

  return { setRenderer, refresh, makeQuicklook };
};
