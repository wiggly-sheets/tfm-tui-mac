// --- Boot-time fixed nodes: the grid scroller, the rubber-band selection rect
// and the drag ghost are built ONCE, post-mount, and live for the whole app
// lifetime. Ids must stay byte-identical (`tfm-scroll`, BAND_ID,
// DRAG_GHOST_ID + its `-label`) — grid-input, hit-target and ui-lookup find
// them by id later. Mouse handlers arrive via ctx; the band gesture fns come
// straight from ./grid-input so the wiring can't drift from the gesture
// state machine. ---

import { ASCIIFont, Box, type CliRenderer, type MouseEvent, ScrollBoxRenderable, Text } from "@opentui/core";
import { chromeSurface, type UiStyle } from "./style";
import type { SlotElement } from "./ui-slots";
import type { ListEntry } from "./ui-menu";
import type { Theme } from "../config/config";
import type { SidebarTitleMode, PathbarPosition } from "../config/config-schema";
import { type LayoutNode, paneColId, paneHostId, type PaneId, panePrefix, scrollerId } from "../app/layout";
import {
  BAND_ID,
  DRAG_GHOST_ID,
  bandActive,
  beginBand,
  finalizeBand,
  updateBandRect,
  type BandCtx,
} from "../input/grid-input";

// --- Pre-mount skeleton: the sidebar title block and the three-panel app
// container. Ids are painted once at boot and repainted by rethemeChrome via
// findDescendantById — they must stay byte-identical. ---

// eager object, NOT a getter — these three ctxs read fields directly, so the
// type must reject the themeGet function (a bare Record<string, any> would
// silently accept it and every field read would be undefined at boot).
// [ui] sidebar-title: what sits above the places sidebar.
//   tfm   = the ORIGINAL title: accent ASCII wordmark + "terminal file manager"
//   files = the same wordmark style spelling "Files", sidebar white, no tagline
//   none  = the block keeps its rows but paints nothing
// Both children are built in EVERY mode and flipped by visibility, so a mode
// change is a retheme paint (.text/.color/.visible — no node creation).

export const buildTitle = (opts: { width: number; colors: Theme; mode?: SidebarTitleMode }): SlotElement => {
  const mode = opts.mode ?? "tfm";
  const files = mode === "files";
  return Box(
    {
      id: "tfm-title-box",
      width: opts.width,
      // files shows only the 2-row wordmark (no tagline): one row shorter, so
      // the centered wordmark keeps tfm's 1-above/1-below breathing room
      // instead of gaining a second dead row on top
      height: files ? 4 : 5,
      visible: mode !== "none",
      flexDirection: "column",
      justifyContent: "center",
      paddingLeft: 1,
    },
    ASCIIFont({
      id: "tfm-title-font",
      text: files ? "Files" : "tfm",
      font: "tiny",
      // files runs the sidebar white (the accent hue read as a link); tfm keeps
      // the original accent wordmark
      color: files ? opts.colors.white : opts.colors.accent,
      visible: mode === "tfm" || files,
    }),
    Text({
      id: "tfm-title-sub",
      content: " terminal file manager",
      fg: opts.colors.sidebarFgMuted,
      visible: mode === "tfm",
    }),
  );
};

type AppContainerOpts = {
  sw: number;
  sideInnerW: number;
  colors: Theme; // eager object — see buildTitle
  uiStyle: UiStyle;
  // transparent-bg force: chrome rest fills clear so the terminal shows through
  transparentForce?: boolean;
  previewWidth: number;
  previewEnabled: boolean;
  // right-region: preview and the info sidebar SHARE one column (info wins
  // when both are on), so only one of the two panes is ever visible
  infoEnabled?: boolean;
  // [ui] toolbar: the global strip row's boot height. 0 = the configured list
  // is empty — no row is occupied (the strip re-applies this after runtime
  // edits). Default 1.
  toolbarHeight?: number;
  title: SlotElement;
};

export const buildAppContainer = (o: AppContainerOpts): SlotElement =>
  Box(
    { width: "100%", height: "100%", flexDirection: "row" },
    Box(
      {
        id: "tfm-sidebar-root",
        width: o.sw,
        height: "100%",
        ...chromeSurface(o.uiStyle, o.colors, o.colors.sidebarBg, o.transparentForce ? "force" : undefined),
        flexDirection: "column",
        // auto-hide animation clips the label column instead of rebuilding rows
        overflow: "hidden",
      },
      o.title,
      Box({ id: "tfm-places", width: o.sideInnerW, flexDirection: "column" }),
    ),
    Box(
      {
        id: "tfm-main",
        flexGrow: 1,
        height: "100%",
        ...chromeSurface(o.uiStyle, o.colors, o.colors.bg, o.transparentForce ? "force" : undefined),
        flexDirection: "column",
      },
      // global customizable toolbar row (app/toolbar-items): the strip widget
      // mounts itself here in wireChrome (`tfm-toolbar-strip`). Height 0 = an
      // empty [ui] toolbar, so no row is occupied. Fixed 3-cell items clip
      // here — boxes do not clip by default.
      Box({
        id: "tfm-toolbar",
        width: "100%",
        height: o.toolbarHeight ?? 1,
        flexDirection: "row",
        overflow: "hidden",
      }),
      // pane columns mount here at runtime (wiring/panes -> buildPaneTree):
      // the layout tree can split/close after boot, so the skeleton only
      // provides the host box. Status + terminal stay global below it.
      Box({ id: "tfm-panes", flexGrow: 1, width: "100%", flexDirection: "row" }),
      // status bar sits above the embedded terminal pane (zero-height until opened),
      // so with a terminal open the bar hugs its top edge instead of sinking below it
      Box(
        {
          id: "tfm-status",
          width: "100%",
          height: 1,
          flexDirection: "row",
          justifyContent: "flex-end",
          paddingRight: 1,
        },
        Text({ id: "tfm-status-label", content: "", fg: o.colors.sidebarFgMuted, flexShrink: 1 }),
      ),
      Box({ id: "tfm-term-host", width: "100%", height: 0, flexDirection: "column", overflow: "hidden" }),
    ),
    Box({
      id: "tfm-preview",
      width: o.previewWidth,
      height: "100%",
      // info replaces preview when both are on (one shared right column)
      visible: o.previewEnabled && !o.infoEnabled, // display:none in yoga: takes no layout space when hidden
      ...chromeSurface(o.uiStyle, o.colors, o.colors.sidebarBg, o.transparentForce ? "force" : undefined),
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      // auto-hide animation clips the content instead of rebuilding it
      overflow: "hidden",
    }),
    Box({
      id: "tfm-info",
      width: o.previewWidth,
      height: "100%",
      visible: o.infoEnabled,
      ...chromeSurface(o.uiStyle, o.colors, o.colors.sidebarBg, o.transparentForce ? "force" : undefined),
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
      overflow: "hidden",
    }),
  );

// --- One pane column: its own top bar, tab strip and grid host. p0/p1 keep
// their byte-identical legacy ids (paneColId/paneHostId); new leaves share the
// same shape. `host` is returned so wiring/panes can mount the scroller in it. ---

// the tab-chip vocabulary (ui-chrome renderTabbar) only paints the legacy
// p0/p1 strips. A p2+ leaf would get an empty strip, so it never shows one.
const rendersTabChips = (id: PaneId): boolean => id === "p0" || id === "p1";

// [ui] pathbar-position: where the breadcrumb toolbar sits in the column.
// wiring/panes supplies it per call (() => core.config.ui.pathbarPosition);
// there is no module-level fallback, so a missing value is a wiring bug.
export const buildPaneColumn = (o: {
  id: PaneId;
  toolbarShell: SlotElement;
  tabBarVisible: boolean;
  pathbarPosition: () => PathbarPosition;
}): { col: SlotElement; host: SlotElement } => {
  const host = Box({ id: paneHostId(o.id), flexGrow: 1, width: "100%", flexDirection: "column" });
  const tabbar = Box({
    id: `${panePrefix(o.id)}tabbar`,
    width: "100%",
    height: 1,
    flexDirection: "row",
    columnGap: 1,
    // tab chips shrink to fit, and past the minimum the tail clips here
    // instead of bleeding over the grid
    overflow: "hidden",
    visible: o.tabBarVisible && rendersTabChips(o.id),
  });
  const pos = o.pathbarPosition();
  const kids: SlotElement[] =
    pos === "bottom"
      ? [tabbar, host, o.toolbarShell]
      : pos === "hidden"
        ? [tabbar, host]
        : [o.toolbarShell, tabbar, host];
  const col = Box({ id: paneColId(o.id), flexGrow: 1, height: "100%", flexDirection: "column" }, ...kids);
  return { col, host };
};

// --- Recursive pane-tree renderer: an h-split is a row, a v-split a column,
// and one divider sits between each pair of siblings (the first keeps the
// legacy `tfm-pane-divider` id; the rest are `-N`). Leaf columns are the
// persistent nodes owned by wiring/panes (re-added here on every rebuild). ---
export const buildPaneTree = (
  node: LayoutNode,
  columnFor: (id: PaneId) => SlotElement,
  dividerColor: string,
  counter: { n: number } = { n: 0 },
): SlotElement => {
  if (node.kind === "leaf") return columnFor(node.id);
  const row = node.orientation === "h";
  const kids: SlotElement[] = [];
  node.children.forEach((child, i) => {
    if (i > 0) {
      const id = counter.n === 0 ? "tfm-pane-divider" : `tfm-pane-divider-${counter.n}`;
      counter.n++;
      kids.push(
        Box({
          id,
          width: row ? 1 : "100%",
          height: row ? "100%" : 1,
          backgroundColor: dividerColor,
        }),
      );
    }
    kids.push(buildPaneTree(child, columnFor, dividerColor, counter));
  });
  return Box({ flexGrow: 1, width: "100%", height: "100%", flexDirection: row ? "row" : "column" }, ...kids);
};

type PaneScrollerCtx = {
  renderer: CliRenderer;
  colors: Theme; // eager object — see buildTitle
  id: PaneId;
  bandCtx: BandCtx;
  // clicking a pane focuses it before any selection/band work, so the facade
  // selection + status target the right pane
  focusPane: () => void;
  // drop released over the pane's empty background = move into that pane's cwd
  dropIntoPane: () => void;
  closeFileMenu: () => void;
  clearSearch: () => void;
  blurTerminal: () => void;
  pathEditMode: () => boolean;
  exitPathEdit: () => void;
  isRenaming: () => boolean;
  finishInlineRename: (commit: boolean) => void;
  clearTileSelection: () => void;
  openContextMenu: (x: number, y: number, title: string, entries: ListEntry[]) => void;
  emptyAreaEntries: (x: number, y: number) => ListEntry[];
};

// grid scroller thumb/track in theme colors instead of the upstream gray
// defaults (#9a9ea3 on #252527): a quiet muted thumb on an invisible bed
// (track == main bg). Shared with rethemeChrome so a theme flip repaints
// the live bars without rebuilding the scrollers.
export const scrollbarTrackColors = (colors: Theme): { backgroundColor: string; foregroundColor: string } => ({
  backgroundColor: colors.bg,
  foregroundColor: colors.sidebarFgMuted,
});

// --- One pane's grid scroller. Ids stay byte-identical to the legacy pair
// (`tfm-scroll` / `tfm-scroll-2`) so grid-input, hit-target and ui-lookup keep
// finding them; new leaves get `tfm-scroll-<id>`. Built by wiring/panes for
// every leaf, at boot and on each split. ---
export const buildPaneScroller = (ctx: PaneScrollerCtx): ScrollBoxRenderable => {
  // NEVER keyboard-focusable (scroller + BOTH bars). OpenTUI's autoFocus
  // focuses the nearest focusable ancestor on ANY left click, and a focused
  // ScrollBox/ScrollBar turns arrows/j/k/pgup/pgdn/home/end into a
  // 1/5-viewport self-scroll: it fights the selection scroll and keeps
  // scrolling behind an open modal. tfm owns every grid key (the router also
  // preventDefaults consumed keys); the wheel needs no focus.
  //
  // Set through the SETTER, not the option: `options.focusable` is ignored on
  // a renderable whose defaultFocusable is true (probed on this fork).
  const scroller = new ScrollBoxRenderable(ctx.renderer, {
    id: scrollerId(ctx.id),
    flexGrow: 1,
    width: "100%",
    scrollY: true,
    viewportCulling: true,
    contentOptions: { flexDirection: "column" },
    // theme the built-in bar (trackOptions land on its inner Slider);
    // visibility still auto-hides when the listing fits the viewport
    verticalScrollbarOptions: { trackOptions: scrollbarTrackColors(ctx.colors) },
    onMouseDown: (ev: MouseEvent) => {
      ctx.focusPane();
      ctx.closeFileMenu();
      ctx.clearSearch();
      ctx.blurTerminal();
      if (ctx.pathEditMode()) {
        ctx.exitPathEdit();
        return;
      }
      if (ctx.isRenaming()) ctx.finishInlineRename(false);
      // left-click clears (and may start a rubber band); right-click opens the
      // background menu WITHOUT cancelling the selection (Nautilus behavior)
      if (ev.button === 0) ctx.clearTileSelection();
      // band shows only once a drag actually moves the pointer
      beginBand(ev);
      if (ev.button === 2) ctx.openContextMenu(ev.x, ev.y, "", ctx.emptyAreaEntries(ev.x, ev.y));
    },
    onMouseDrag: (ev: MouseEvent) => updateBandRect(ctx.bandCtx, ev),
    onMouseDragEnd: (ev: MouseEvent) => finalizeBand(ctx.bandCtx, ev),
    onMouseUp: (ev: MouseEvent) => {
      if (bandActive()) finalizeBand(ctx.bandCtx, ev);
    },
    // dropping onto the pane's background (no tile under the cursor) targets
    // the pane's current directory — otherwise an empty destination pane can
    // never receive a drag
    onMouseDrop: () => ctx.dropIntoPane(),
  });
  scroller.focusable = false;
  scroller.verticalScrollBar.focusable = false;
  scroller.horizontalScrollBar.focusable = false;
  return scroller;
};

// --- Boot overlays: the rubber-band selection rect and the drag ghost. Built
// ONCE, post-mount, and live for the whole app lifetime. Ids must stay
// byte-identical (BAND_ID, DRAG_GHOST_ID + its `-label`). ---
export const buildBootOverlays = (ctx: { renderer: CliRenderer; colors: Theme; isTtyMode(): boolean }): void => {
  try {
    ctx.renderer.root.add(
      Box({
        id: BAND_ID,
        visible: false,
        position: "absolute",
        zIndex: 2500,
        border: true,
        borderStyle: "rounded",
        borderColor: ctx.isTtyMode() ? ctx.colors.hoverBg : ctx.colors.accent,
      }),
    );
  } catch (err) {
    console.error("buildBootOverlays: band add failed", err);
  }

  try {
    ctx.renderer.root.add(
      Box(
        {
          id: DRAG_GHOST_ID,
          visible: false,
          position: "absolute",
          left: 0,
          top: 0,
          width: 12,
          height: 1,
          zIndex: 4000,
          backgroundColor: ctx.isTtyMode() ? ctx.colors.accentBg : ctx.colors.accent,
          flexDirection: "row",
          paddingLeft: 1,
        },
        Text({
          id: `${DRAG_GHOST_ID}-label`,
          content: "moving 0 items",
          fg: ctx.isTtyMode() ? ctx.colors.white : ctx.colors.bg,
        }),
      ),
    );
  } catch (err) {
    console.error("buildBootOverlays: drag ghost add failed", err);
  }
};
