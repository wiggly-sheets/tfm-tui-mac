// --- Shared grid contract: the pane state the grid paints and the ctx seam it
// receives. A LEAF on purpose (types only, no value imports): ui-grid, its row
// builders and its window math all need this shape, and keeping it here means
// those three can import it without a cycle back into ui-grid. ---

import type { Theme } from "../config/config";
import type { ScrollerLike } from "../lib/node-like";
import type { HoverLiftOpts, ViewMode, WrapMode } from "../config/config-schema";
import type { ArchiveEntryInfo } from "../fs/archive";
import type { Entry } from "../fs/listing";
import type { TileMouseHandlers } from "../input/grid-input";
import type { Selection } from "../input/selection";
import type { SortMode } from "../lib/sort";
import type { Scheduler } from "../lib/uiutil";
import type { FileAnimMode } from "./ui-grid-anim";
import type { IconSlotHandle, IconState, ThumbJob } from "./ui-slots";
import type { UiStyle } from "./style";

export type GridState = {
  cwd: string;
  showHidden: boolean;
  sortBy: SortMode;
  sortAsc: boolean;
  // one-shot: a launch FILE path to highlight after the first build (set by
  // the CLI, consumed + cleared here)
  pendingSelect?: string | null;
};

// the archive folder view's seam (wiring/grid owns the fs side): the pane cwd
// is an archive location (fs/uri's ARCHIVE_URI, model in app/archive-nav).
// `enterable` marks an archive the pane may OPEN as a folder — the renderer
// flips that tile to a directory row, so Enter/double-click navigate into it
// (app/nav maps the file path to its location). `list` returns the container's
// members, null when the lane cannot list it (then the pane shows why).
export type ArchiveBrowseCtx = {
  enterable(name: string): boolean;
  list(archive: string): Promise<ArchiveEntryInfo[] | null>;
};

export type GridRendererCtx = {
  termW(): number;
  termH(): number;
  scroller(): ScrollerLike | null;
  state: GridState;
  searchQuery(): string;
  // [ui] recursive-search: type-to-search walks the subtree (fd/walk) instead
  // of filtering the open dir; test seam injects a fake backend. Required on
  // GridCtx (wiring/grid supplies the real fs/search backend); optional here
  // only so the columns renderer's loose ctx need not carry it.
  recursiveSearch(): boolean;
  searchTree?(root: string, query: string, opts?: { hidden?: boolean; signal?: AbortSignal }): Promise<Entry[]>;
  pathEditMode(): boolean;
  // geometry — live getters, rewritten by applyConfig
  sw(): number;
  tileW(): number;
  tileH(): number;
  iconCells(): number;
  // hover lift headroom at build time: flags tiles with one spare cell for
  // the lift direction so the hovered tile can nudge without landing on
  // chrome or a wrapped label.
  hoverLiftOpts?(): HoverLiftOpts;
  listRowH(): number;
  uiStyle(): UiStyle;
  colors(): Theme;
  previewEnabled(): boolean;
  previewWidth(): number;
  viewMode(): ViewMode;
  // raster-affecting state ([ui] icons + tty mode + force-glyph): tiles paint a
  // raster or a bare glyph without the listing changing, so without this the
  // rebuild early-outs and a graphics-mode toggle visibly does nothing until
  // restart. Deliberately OUT of contentSigOf: a mode flip rebuilds silently
  // instead of replaying the intro cascade.
  rasterSig?(): string;
  // transparent-bg force: empty/loading panes clear their fill so the terminal
  // shows through (tile fills clear via selection.setTileVisual). Optional so
  // test fakes keep working.
  transparentForce?(): boolean;
  // global line-wrap mode ([ui] wrap-mode): grid tile labels wrap in this
  // mode, preview bodies follow it for code. Part of the content sig.
  wrapMode(): WrapMode;
  reservedRight(): number;
  // per-pane content width; when absent falls back to termW - sw - reservedRight
  // (single-pane callers / tests)
  availW?(): number;
  // unique tile id prefix per pane (dual pane) so both panes' tile ids can't
  // collide in the global renderable registry; default "tfm-tile-"
  tileIdPrefix?: string;
  // ui-slots
  cellMetrics(): { cellW: number; cellH: number; aspect: number };
  makeIconSlot(name: string, states: IconState[], heightCells?: number, initialState?: number): IconSlotHandle;
  pushThumbJob(job: ThumbJob): void;
  nextIconId(): string;
  drainIconQueue(): void | Promise<void>;
  drainThumbs(): void | Promise<void>;
  stripSelectable(): void;
  // in-place stat-cell repaint for stats-only ticks (list view size/date Text
  // nodes carry `${rowId}-size` / `${rowId}-date` ids); absent in old fakes, so
  // the fast path stays off there and behavior is unchanged
  setTextOnId?(id: string, s: string): void;
  // row-build failure sink (a throwing row degrades to a placeholder, never a
  // blank grid); optional so test fakes keep working, wiring passes dlog
  log?(msg: string): void;
  // clock for the play-cooldown gate (tests drive a virtual one); production
  // reads wall time. Required on GridCtx (wiring/grid supplies Date.now);
  // optional here only for the columns renderer's loose ctx.
  now?(): number;
  // animate the freshly built tiles/rows in ([ui] file-animation); no-op on
  // "off". `inner` is the single container node slide animates; passing an
  // empty target stops any in-flight animation (called before clearGrid).
  // `total` is the full file count when `tiles` is capped (visible-only);
  // `rows`/`rowsTotal` are the grid-view row boxes for the row-granularity
  // cascade (empty in list view — its rows ARE the tiles).
  fileAnim(target: {
    tiles: string[];
    rows?: string[];
    rowsTotal?: number;
    inner?: string | null;
    total?: number;
    enterFrom?: "top" | "bottom";
  }): FileAnimMode;
  // [ui] file-animation-visible-only: hand only the tiles on screen to the
  // animator (off-screen ones would cost a native opacity push each per frame)
  fileAnimVisibleOnly(): boolean;
  // scroll-reveal: animate the rows a window slide just mounted (rides the
  // file-animation master; no-op while that is off). Always on while the
  // grid is windowed — syncWindow only runs on windowed builds.
  // [ui] file-animation-scroll-reveal-delay-ms: settle window before the
  // reveal plays (0 = play every notch, like before). Virtual-clock seam:
  // tests drive `sched`, production uses real timers. Required on GridCtx
  // (wiring/grid supplies globalThis); optional here for columns' loose ctx.
  fileAnimScrollRevealDelayMs?(): number;
  sched?: Scheduler;
  // [ui] windowed-grid: build only the visible row window (± overscan) and
  // slide it on scroll. Optional so existing test fakes keep the full-build
  // contract; the real default lives in config-schema (on).
  windowedGrid?(): boolean;
  // an inline rename/create edit is live on a tile node — a window slide must
  // never destroy it (the watcher/hover-drawer skip rebuilds the same way;
  // commit/cancel rebuilds or the next scroll notch lands the slide)
  isRenaming?(): boolean;
  // [ui] listings-cache: reuse the folder's raw entry list across repaints
  // (src/fs/listing.ts); optional so test ctxs keep working, default = on
  listingsCache?(): boolean;
  // [ui] listings-cache-stats / listings-cache-ttl (ms; config stores seconds)
  listingsCacheStats?(): boolean;
  listingsCacheTtlMs?(): number;
  // [ui] loading-delay-ms: how long a listing may take before the pane swaps
  // to a "loading…" placeholder instead of keeping the PREVIOUS folder's tiles
  // on screen (0 = swap immediately, large = never). Required on GridCtx
  // (wiring/grid always supplies the config value; absence would silently
  // disable the placeholder). Optional here only for columns' loose ctx.
  loadingDelayMs?(): number;
  // linux console: ASCII spinner frames instead of braille (the console font
  // has no braille block).
  isTtyMode?(): boolean;
  // selection module + mouse handlers
  selection: Selection;
  entryMouseHandlers(entry: Entry, key: string, idx: number): TileMouseHandlers;
  isCutKey(key: string): boolean;
  // open a file by path (columns view's Enter on a file). Columns-only seam:
  // the grid renderer never reads it, so it stays off GridCtx; wiring/grid's
  // columns site always supplies it. Absent = files can't launch from columns.
  openFileDefault?(p: string): void;
  // navigate a directory through the app nav (history push, tab-sync,
  // sync-browsing follow, plugin navigate event). Columns-only seam, same as
  // openFileDefault above. Absent = onNavigate is a no-op in columns fakes.
  navigate?(dir: string): void;
  // misc hooks
  waitForResolution(): Promise<void>;
  clearRenameEdit(): void;
  // pane active flag for dimming inactive panes
  isActive?(): boolean;
  dimInactivePanes?(): boolean;
  // archive browsing (folder view + entering an archive tile). Absent = feature
  // off: a test fake keeps the plain listing, and archives open as files.
  archive?: ArchiveBrowseCtx;
};

// The ctx the GRID renderer actually runs on: every seam wiring/grid always
// supplies. Declared as an intersection (not by tightening GridRendererCtx)
// because the columns renderer shares this contract and reads only a few of
// the seams — its test fakes keep the looser GridRendererCtx. Use this type
// in ui-grid / ui-grid-rows so the production context is checked for
// completeness.
export type GridCtx = GridRendererCtx &
  Required<
    Pick<
      GridRendererCtx,
      | "hoverLiftOpts"
      | "rasterSig"
      | "transparentForce"
      | "availW"
      | "tileIdPrefix"
      | "setTextOnId"
      | "log"
      | "fileAnimScrollRevealDelayMs"
      | "windowedGrid"
      | "isRenaming"
      | "listingsCache"
      | "listingsCacheStats"
      | "listingsCacheTtlMs"
      | "isTtyMode"
      | "isActive"
      | "dimInactivePanes"
      | "archive"
      | "searchTree"
      | "now"
      | "sched"
      | "loadingDelayMs"
    >
  >;
