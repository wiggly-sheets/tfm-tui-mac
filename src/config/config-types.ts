// --- The config type vocabulary: every section shape (ui/theme/keys/update),
// the row types the schema tables are built from, and the enum unions the
// [ui] rows draw from. A leaf with no imports beyond lib/sort's SortMode, so
// ./keybinds, ./settings-row and ./serialize can name these types without
// importing ./config-schema (the barrel beside this file) — the import graph
// stays acyclic (imports.test.ts). config-schema re-exports every name here.

import type { SortMode } from "../lib/sort";

export type Theme = {
  bg: string;
  sidebarBg: string;
  sidebarFg: string;
  sidebarFgMuted: string;
  accent: string;
  accentBg: string;
  hoverBg: string;
  border: string;
  divider: string;
  white: string;
  syntaxString: string;
  syntaxNumber: string;
  syntaxType: string;
  syntaxFunction: string;
  syntaxOperator: string;
  syntaxProperty: string;
  ansi0: string;
  ansi1: string;
  ansi2: string;
  ansi3: string;
  ansi4: string;
  ansi5: string;
  ansi6: string;
  ansi7: string;
  ansi8: string;
  ansi9: string;
  ansi10: string;
  ansi11: string;
  ansi12: string;
  ansi13: string;
  ansi14: string;
  ansi15: string;
};

export type ViewMode = "grid" | "list" | "columns";

// animation vocabulary shared by the file / sidebar / topbar / directory-bar
// rows. SlideDir and EaseKey mirror ./ui/ui-grid-anim's option types (the
// renderer's own); each row's values list exactly these.
export type SlideDir = "up" | "down" | "left" | "right";
export type EaseKey = "linear" | "ease-out" | "ease-in-out";
// sidebar intro style ([ui] sidebar-animation-style)
export type SidebarAnimationStyle = "fade" | "slide" | "stagger" | "stagger-slide";
// directory-bar travel ([ui] directory-bar-dir)
export type DirectoryBarDir = "left" | "right" | "up" | "down";

// breadcrumb-bar placement ([ui] pathbar-position): where the toolbar row sits
// inside each pane column. Cold-boot only — the pane column DOM order is baked
// when the leaf is built, so the rows are restart-flagged.
export type PathbarPosition = "top" | "bottom" | "hidden";

// shell hand-back ([ui] exit-cwd): which directory the wrapper that set
// $TFM_CWD_FILE lands in once tfm exits. A TUI child can never move its parent
// shell, so the directory travels through that file. `default` = the launch
// directory (a no-op for the shell that started tfm); `active-pane` = the
// active pane's directory. Nothing is written when $TFM_CWD_FILE is unset.
export type ExitCwdMode = "default" | "active-pane";

// line-wrap vocabulary ([ui] wrap-mode): how over-long lines render
// everywhere (grid tile labels, code preview, markdown). none cuts,
// char slices mid-token, word breaks at spaces (spaceless runs still slice).
export type WrapMode = "none" | "char" | "word";

// surface-style vocabulary — the ui-style key's value type. The solid/outline
// painting decisions live in ./style (the surface seam), which re-exports this.
export type UiStyle = "solid" | "outline" | "outline-partial";

// tile hover-lift controls ([ui] file-hover-*): which way the icon moves (one
// cell, the terminal minimum) and whether the filename rides along. The grid
// only lifts tiles that have one spare cell; the rest keep the highlight.
export type HoverLiftDirection = "up" | "down" | "left" | "right";
export type HoverLiftOpts = {
  enabled: boolean;
  direction: HoverLiftDirection;
  includeLabel: boolean;
};

// sidebar row hover-nudge controls ([ui] sidebar-hover-*). Rows are one cell
// tall with icons in a shared column, so a vertical nudge would always paint
// over a neighbour's icon — only the horizontal pair is offered.
export type SidebarHoverDirection = "left" | "right";
export type SidebarHoverOpts = {
  enabled: boolean;
  direction: SidebarHoverDirection;
  includeLabel: boolean;
};

// terminal-bg vocabulary ([ui] transparent-bg): how the app background relates
// to the terminal's own bg. `off` forces opaque (bg nudged off the terminal
// default so kitty background_opacity can't composite through); `on`
// keeps the faithful theme hex and leaves the renderer transparent (panels
// still paint their fills); `force` additionally clears every chrome rest
// fill so the terminal bg shows through regardless of the preset's bg.
export type TransparentBgMode = "off" | "on" | "force";
// icon-raster mode. `opaque` flattens every icon onto its surface bg
// (default); `transparent` keeps alpha everywhere (may fringe on some
// terminals); `transparent-partial` keeps alpha except inside FLOATING layers
// (menus/dialogs), whose rasters flatten so an opaque island never blends the
// desktop through.
export type IconMode = "opaque" | "transparent" | "transparent-partial";
// what the block above the places sidebar shows. `tfm` = the original block
// (accent ASCII wordmark + tagline); `files` = the same wordmark style spelling
// "Files" in the sidebar white, no tagline; `none` = the block keeps its rows
// but paints nothing. Was a bool (true = wordmark, false = none) — a boolean
// value still migrates.
export type SidebarTitleMode = "tfm" | "files" | "none";

// icon-raster style. `filled` = solid icon rasters (default); `outline` =
// hollow icon rasters where the set ships an outline sibling (icons with no
// outline variant — power, sort, pause, content-*, chevrons, … — stay filled,
// as do close/check whose MDI "outlines" are different busy icons).
export type IconStyle = "filled" | "outline";

// global thumbnail fitting policy ([ui] thumbnail-fit): fit shows the whole
// source without distortion, crop fills the area and cuts overflow, stretch
// fills the area and distorts the source. It applies to every image/video
// thumbnail surface (grid, list, preview, and the properties hero).
export type ThumbnailFitMode = "fit" | "crop" | "stretch";

// tty mode for the Linux console / dumb terminals (no kitty graphics, no
// Nerd-Font PUA): forces list view + ASCII glyphs + no rasters/thumbs and
// paints one STATIC console palette (dark/light by configured-bg brightness —
// user [theme] hues are ignored, the VT can't show them). Text-cell anims stay
// on. `auto` follows the TERM prefix (same rule as gpm mouse), `on`/`off`
// override. No Linux console exists on macOS, so there `auto` only fires for
// dumb/vt terms.
export type TtyMode = "auto" | "on" | "off";

export type UiConfig = {
  sidebarWidth: number;
  // places sidebar shown/hidden (the toggleSidebar keybind). Visibility, not
  // width: the hover drawer still owns the panel's width while auto-hide runs.
  sidebarVisible: boolean;
  tileWidth: number;
  tileHeight: number;
  iconCells: number;
  doubleClickMs: number;
  showHidden: boolean;
  recursiveSearch: boolean;
  sortMode: SortMode;
  previewEnabled: boolean;
  infoSidebar: boolean;
  previewWidth: number;
  batPreview: boolean;
  terminalHeight: number;
  dualPane: boolean;
  vim: boolean;
  dimInactivePanes: boolean;
  syncBrowsing: boolean;
  sidebarAutoHide: boolean;
  sidebarCollapseStyle: string;
  previewAutoHide: boolean;
  previewCollapseStyle: string;
  terminalAutoHide: boolean;
  terminalCollapseStyle: string;
  hoverZoneCells: number;
  hoverOpenDelayMs: number;
  hoverCloseDelayMs: number;
  hoverAnimMs: number;
  restoreSession: boolean;
  exitCwd: ExitCwdMode;
  persistUndo: boolean;
  followTerminal: boolean;
  transparentBg: TransparentBgMode;
  icons: IconMode;
  thumbnailFit: ThumbnailFitMode;
  iconStyle: IconStyle;
  ttyMode: TtyMode;
  forceGlyph: boolean;
  sidebarTitle: SidebarTitleMode;
  sidebarSectionTitles: boolean;
  sidebarShowRecent: boolean;
  sidebarShowStarred: boolean;
  sidebarShowTrash: boolean;
  sidebarShowUserDirs: boolean;
  sidebarShowBookmarks: boolean;
  sidebarShowDevices: boolean;
  sidebarShowNetwork: boolean;
  uiStyle: UiStyle;
  tabBar: boolean;
  pathbarPosition: PathbarPosition;
  viewMode: ViewMode;
  // global toolbar item ids, left to right (parsed by app/toolbar-items.ts)
  toolbar: string[];
  // bottom-bar icon-size slider visibility (grid view with live image graphics
  // only). The slider drives the EXISTING grid zoom (tileW/H + iconCells).
  iconSizeSlider: boolean;
  toastDurationMs: number;
  typeToSearch: boolean;
  dragThresholdCells: number;
  mouseResizeSidebar: boolean;
  mouseResizeSplit: boolean;
  mouseResizePreview: boolean;
  listRowHeight: number;
  wrapMode: WrapMode;
  fileAnimation: boolean;
  fileAnimationSlide: boolean;
  fileAnimationStagger: boolean;
  fileAnimationMs: number;
  fileAnimationStaggerPct: number;
  fileAnimationSlidePct: number;
  fileAnimationSlideDir: SlideDir;
  fileAnimationEase: EaseKey;
  fileAnimationScrollRevealDelayMs: number;
  fileAnimationContainerFade: boolean;
  fileAnimationVisibleOnly: boolean;
  fileAnimationRowGranularity: boolean;
  fileAnimationMaxFiles: number;
  windowedGrid: boolean;
  loadingDelayMs: number;
  listingsCache: boolean;
  listingsCacheStats: boolean;
  listingsCacheTtl: number;
  fileHoverAnimation: boolean;
  fileHoverIncludeLabel: boolean;
  fileHoverDirection: HoverLiftDirection;
  sidebarAnimation: boolean;
  sidebarAnimationStyle: SidebarAnimationStyle;
  sidebarAnimationMs: number;
  sidebarAnimationSlideCells: number;
  sidebarAnimationSlideDir: string;
  sidebarAnimationStaggerPct: number;
  sidebarAnimationEase: string;
  sidebarAnimationIncludeTitle: boolean;
  sidebarHoverAnimation: boolean;
  sidebarHoverIncludeLabel: boolean;
  sidebarHoverDirection: SidebarHoverDirection;
  topbarAnimation: boolean;
  topbarAnimationStyle: string;
  topbarAnimationMs: number;
  topbarAnimationSlideCells: number;
  topbarAnimationSlideDir: string;
  topbarAnimationStaggerPct: number;
  topbarAnimationEase: string;
  directoryBarAnimation: boolean;
  directoryBarStyle: string;
  directoryBarMs: number;
  directoryBarSlideCells: number;
  directoryBarDir: DirectoryBarDir;
  directoryBarStaggerPct: number;
  directoryBarEase: string;
  showLaunchTime: boolean;
};

// --- keybind actions (section [keys], kebab-case in TOML, camel props here) ---
// Directional nav (move*/openSelected/extend*/page*/first/last) is one shared
// vocabulary read in every context (grid, sidebar focus, file menu, esc menu,
// search commit) — one row moves everywhere, so no cross-action conflicts.
export type KeyAction =
  | "quit"
  | "restart"
  | "openMenu"
  | "toggleHelp"
  | "toggleHidden"
  | "reloadPlaces"
  | "newTab"
  | "closeTab"
  | "nextTab"
  | "prevTab"
  | "selectAll"
  | "trash"
  | "renameOrRestore"
  | "copy"
  | "cut"
  | "duplicate"
  | "paste"
  | "undo"
  | "redo"
  | "parentDir"
  | "histBack"
  | "histForward"
  | "showProps"
  | "newFolder"
  | "newFile"
  | "pathEdit"
  | "togglePreview"
  | "toggleInfoSidebar"
  | "toggleSidebar"
  | "openTerminal"
  | "connectServer"
  | "toggleView"
  | "refresh"
  | "zoomIn"
  | "zoomOut"
  | "nextTheme"
  | "nextKeymap"
  | "toggleDualPane"
  | "toggleSyncBrowsing"
  | "splitPaneHorizontal"
  | "splitPaneVertical"
  | "closePane"
  | "presetSingle"
  | "presetTwoCol"
  | "presetTwoRow"
  | "presetThreePane"
  | "switchPane"
  | "focusPaneLeft"
  | "focusPaneRight"
  | "focusPaneUp"
  | "focusPaneDown"
  | "copyToOtherPane"
  | "moveToOtherPane"
  | "moveUp"
  | "moveDown"
  | "moveLeft"
  | "moveRight"
  | "openSelected"
  | "extendUp"
  | "extendDown"
  | "extendLeft"
  | "extendRight"
  | "pageUp"
  | "pageDown"
  | "firstItem"
  | "lastItem"
  | "toggleFocused"
  | "invertSelection"
  | "startSearch"
  | "cycleSort"
  | "reverseSort"
  | "goHome"
  | "goToFolder"
  | "toggleQuicklook"
  | "editToolbar";

export type KeysConfig = Record<KeyAction, string[]>;

// [update] self-update knobs. Config-file only: there is deliberately no
// settings-GUI row (a self-updater is not something to flip mid-session).
export type UpdateConfig = { check: boolean };

export type Config = { ui: UiConfig; theme: Theme; keys: KeysConfig; update: UpdateConfig };

// --- schema ---

export type GuiGroup =
  | "appearance"
  | "layout"
  | "animations"
  | "optimization"
  | "behavior"
  | "files"
  | "advanced"
  | "keys";

type RowBase = {
  tomlKey: string;
  doc: string;
  label: string;
  group?: GuiGroup;
  // GUI-only section divider (ignored by parse/serialize): when set on
  // consecutive rows, settings-model renders one header row where the
  // subsection name changes. Rows without one belong to the group's namesake.
  subsection?: string;
  // cold-boot-only keys (sidebar/topbar intros, session restore, launch
  // toast): nothing re-runs them mid-session, so the settings GUI badges
  // these rows ("needs restart" footer + one toast on adjust) and the
  // serializer appends "(needs restart)" to their TOML doc comments.
  restart?: boolean;
  // progressive disclosure: the row renders only while this holds (read live
  // against the current ui config on every panel build). Same-section only,
  // except reveal-delay's windowed-grid gate (documented allowlist) — a
  // hidden row must always be one glance from its master toggle, never in
  // another category. Masters themselves are always visible.
  showWhen?: (ui: UiConfig) => boolean;
  // settings-adjust cost: "live" = consumers read the key on next use and the
  // panel repaints its own value text, so the heavy renderAll steps are not
  // needed. Omitted = rebuild — the safe default, so a newly added visual key
  // is never silently skipped. ui-retheme derives its render-exempt set here.
  apply?: "live" | "rebuild";
};

// ui rows carry `prop: keyof UiConfig`, so a mistyped prop fails to compile and
// the parse/default paths index UiConfig without a cast.
export type UiRow<K extends keyof UiConfig = keyof UiConfig> =
  | (RowBase & {
      kind: "int";
      section: "ui";
      prop: K;
      min: number;
      max: number;
      step: number;
      def: number;
      blurb: string;
      // shown after the number in the settings GUI (never in the TOML comment,
      // which carries its own range text): "26 cells", "12 rows". The blurb
      // stays unit-free by design (plain language — pinned by
      // settings-model.test.ts), so the unit lives HERE.
      unit?: string;
    })
  | (RowBase & { kind: "bool"; section: "ui"; prop: K; def: boolean; blurb: string })
  | (RowBase & { kind: "enum"; section: "ui"; prop: K; values: readonly string[]; def: string; blurb: string })
  | (RowBase & { kind: "strarray"; section: "ui"; prop: K; def: readonly string[]; blurb: string });

export type SchemaRow =
  | UiRow
  | (RowBase & { kind: "key"; section: "keys"; prop: KeyAction; action: KeyAction; def: string[]; blurb: string })
  | (RowBase & { kind: "hex"; section: "theme"; prop: keyof Theme; def: string; group?: undefined })
  | (RowBase & { kind: "bool"; section: "update"; prop: keyof UpdateConfig; def: boolean });

export type KeyRow = Extract<SchemaRow, { kind: "key" }>;
export type ThemeRow = Extract<SchemaRow, { kind: "hex" }>;
export type UpdateRow = Extract<SchemaRow, { section: "update" }>;
export type UiSchemaRow = UiRow;
