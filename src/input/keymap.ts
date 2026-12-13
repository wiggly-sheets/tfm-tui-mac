// --- Keyboard router: ONE keypress entry point with a strict precedence
// chain — capture > terminal > quit/restart > overlay-modals
// (prompt/go-to-folder/bulk-rename/conflict/yes-no/rename/props, which keep
// their keys even above an open pick) > pick > esc-menu > path-edit >
// file menu > search > quicklook > columns > toolbar-edit >
// specifics (histBack/showProps/…) >
// sidebar > extend > grid > parentDir > type-to-search > actions.
// ALL dispatchable keys are remappable via config [keys] (see config-schema.ts):
// the move*/openSelected/extend*/page*/first/last binds drive the grid AND
// every menu/sidebar/search context (one row moves everywhere). Still
// structural: esc-close, tab inside menus, and the type-to-search catch-all
// (gated on the [ui] type-to-search knob — the yazi preset flips it off).
// The order IS load-bearing — do not reorder; handleKey below is the canonical
// sequence, this header mirrors it.
// Every remappable action ALSO lives in the ACTION_TABLE below (same closures)
// so the pick overlay runs exactly what the keypress would. Each row names the
// stage that dispatches it (root/preGrid/extend/grid/parentDir/globals/tabs/
// fileOps) plus its autorepeat and selection policy, so routeKey is the stage
// order and nothing else. ---
import path from "node:path";
import { RECENT_URI, STARRED_URI } from "../fs/uri";
import { archiveParent } from "../app/archive-nav";
import type { KeyAction } from "../config/config-schema";
import { KEY_SCHEMA } from "../config/config-schema";
import { type KeyEventLike, type KeySpec, keyMatch, parseKeySpec } from "../config/keyspec";
import type { Command } from "../lib/command";
import { advanceCursor, invokeIsolated } from "../lib/uiutil";
import type { NotifyLevel } from "../lib/notify-level";
import type { Selection } from "./selection";
import { TileVisual } from "./grid-input";
import type { MaybeNode } from "../lib/node-like";

// Keypress shape the router actually reads. The renderer hands a richer
// object (scan codes, text, meta); dispatch only touches name + modifiers.
// Built on KeyEventLike so the same event can be handed to the config
// matcher and the settings keybind capture without a cast; `control` is
// kitty's alias for ctrl, and the index signature keeps the rest opaque.
type KeyPressEvent = KeyEventLike & {
  control?: boolean;
  repeated?: boolean;
  // OpenTUI's KeyEvent carries this; the fallback shape does not, so the
  // router only ever calls it optionally (tests pass bare objects).
  preventDefault?(): void;
};

// structural subset of index's AppState — the router only touches these
type KeyState = {
  cwd: string;
  showHidden: boolean;
};

export type KeyRouterCtx = {
  byId(id: string): MaybeNode;
  state: KeyState;
  // live keybind lookup — reads config.keys so remaps apply without rebuilds
  keybinds(action: KeyAction): string[];
  quit(): void;
  restart(): void;
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  log(message: string): void;
  // plugin commands with effective binds (live read: remaps apply instantly).
  // Absent = no plugins. Dispatched after core actions, before grid nav and
  // type-to-search — same priority as core togglePreview etc. Core wins ties
  // (checked first), so a conflicting plugin bind is shadowed until remapped.
  pluginCommands?: () => Array<{ id: string; binds: string[]; run: () => void }>;
  // --- modal layers (precedence order) ---
  conflict: {
    isOpen(): boolean;
    closeConflict(policy: "skip"): void;
    // keyboard cursor over Replace/Keep both/Skip (esc stays skip).
    moveFocus(delta: number): void;
    submit(): void;
  };
  yesNo: { isOpen(): boolean; close(): void; moveFocus(delta: number): void; submit(): void };
  // pick overlay (command palette): open instance swallows everything below
  // (typing reaches its focused Input natively, like type-to-search)
  pick: { isOpen(): boolean; handleKey(ev: KeyPressEvent): void };
  // single-line prompt overlay (plugin git-URL entry): same Input-native
  // typing rule
  prompt: { isOpen(): boolean; handleKey(ev: KeyPressEvent): void };
  // go-to-folder popup (Finder-style path jump): its Input owns typing, the
  // router delegates arrows/tab/enter/esc
  goToFolder: { isOpen(): boolean; handleKey(ev: KeyPressEvent): void; open(): void };
  // bulk-rename modal (F2 on a multi-selection): the focused Textarea owns
  // typing; esc cancels, alt+enter submits natively
  bulkRename: { isOpen(): boolean; handleKey(ev: KeyPressEvent): void };
  escMenu: {
    isOpen(): boolean;
    closeMenu(): void;
    moveMenu(d: number): void;
    adjustSelectedSetting(d: number): void;
    menuActivate(): void;
    menuTab(): void;
    openMenu(): void;
    toggleHelp(): void;
    // keybind capture (settings panel): consume the event while recording
    captureKey(e: KeyEventLike): boolean;
  };
  // inline rename in progress: the focused Input owns typing, the router
  // only swallows everything else
  rename: { isActive(): boolean };
  // floating properties dialog + its opener (showProps on the selection,
  // or on the cwd when nothing is selected)
  props: { isOpen(): boolean; close(): void; open(paths: string[]): void };
  // embedded shell: owns the keyboard while focused; open() spawns it here
  terminal: { ownsKeyboard(): boolean; open(): void };
  selection: Selection;
  // columns (Miller/Finder) view: active when the active pane's view mode is
  // "columns". Its left/right/up/down/enter/backspace semantics replace the
  // grid's 2D nav for that pane.
  columns: {
    isActive(): boolean;
    handleKey(ev: KeyPressEvent): boolean;
    renderColumns(): void | Promise<void>;
  };
  // toolbar editor (stage B3): while active it owns esc/arrows/delete exactly
  // like the columns hook owns its arrows; toggle() is the editToolbar action
  toolbarEdit: {
    isActive(): boolean;
    handleKey(ev: KeyPressEvent): boolean;
    toggle(): void;
  };
  // quicklook float (non-modal preview overlay): `scroll`/`page` move the
  // float's body, `close` dismisses it, `toggle` is the toggleQuicklook action
  quicklook: {
    isOpen(): boolean;
    close(): void;
    scroll(lines: number): void;
    page(dir: -1 | 1): void;
    toggle(): void;
  };
  // --- navigation / open ---
  nav: {
    navigate(dir: string): void;
    goBack(): void;
    goFwd(): void;
    openFileDefault(p: string): void;
    // open one grid entry the way the OS would: a directory navigates (macOS
    // .app bundles launch instead — the fs leaf owns that rule), a file opens
    // in its default app
    openPath(path: string, isDir: boolean): void;
    // home dir — backspace target inside virtual views (URIs have no fs parent)
    home: string;
    isVirtualCwd(): boolean;
    // reload the active folder from disk then repaint
    refreshFolder(): void;
  };
  // --- search (type-to-search filter box + its [ui] knob) ---
  // `enabled` is the live knob read: false = bare keys never filter. The yazi
  // preset flips it off (it binds bare j/k/h/l…); `enable` re-arms it on
  // demand for THIS run (never written to config).
  search: {
    visible(): boolean;
    query(): string;
    clear(): void;
    begin(ch: string): void;
    enabled(): boolean;
    enable(): void;
  };
  // --- path edit: the toolbar path Input (enterPathEdit / exitPathEdit) ---
  pathEdit: {
    mode(): boolean;
    inputVisible(): boolean;
    enter(): void;
    exit(): void;
  };
  // --- sidebar: places cursor, visibility, drawer toggle, places reload ---
  sidebar: {
    placesHost: Array<{
      selected: boolean;
      place: {
        scheme?: string;
        path?: string | null;
        mountDevice?: string;
        action?: "connect";
        networkUri?: string;
      };
    }>;
    normalizePlaces(): void;
    mountDevice(dev: string): void;
    // sidebar visibility (live). A hidden sidebar must not take keyboard focus.
    visible(): boolean;
    toggle(): void;
    // reload the sidebar places from the platform (system mounts) then repaint
    reloadPlaces(): void;
  };
  // --- rendering ---
  render: {
    grid(): void | Promise<void>;
    preview(): void | Promise<void>;
    all(): void;
  };
  // --- file menu ---
  fileMenu: {
    state(): {
      idx: number;
      subIdx: number | null;
      entries: Array<{ sep?: boolean; submenu?: unknown[]; action(): void }>;
    } | null;
    close(): void;
    render(): void;
    openSubmenu(): void;
    closeSubmenu(): void;
    moveSubmenu(delta: number): void;
    activateSubmenu(): void;
  };
  // --- tabs ---
  tabs: {
    next(): void;
    prev(): void;
    newTab(): void;
    close(): void;
  };
  // --- file ops ---
  fileops: {
    inTrashView(): boolean;
    confirmDeleteForever(paths: string[]): void;
    trashPaths(paths: string[]): Promise<void>;
    restoreFromTrash(paths: string[]): Promise<void>;
    startInlineRename(p: string): void;
    startInlineCreate(kind: "file" | "folder"): void;
    startBulkRename(paths: string[]): void;
    setClipboard(mode: "copy" | "cut", items: Array<{ path: string; isDir: boolean }>): void;
    duplicate(paths: string[]): void;
    pasteSmart(dir: string): void;
    undoLast(): void;
    redoLast(): void;
    connectServer(raw?: string): void;
    copyToOtherPane(): void;
    moveToOtherPane(): void;
  };
  // --- view/settings toggles (config flips through the single
  // applyConfig -> save path; sort/view state is per-pane) ---
  settings: {
    togglePreview(): void;
    toggleInfoSidebar(): void;
    nextTheme(): void;
    nextKeymap(): void;
    // active pane's sort cycle (single-key sort for the palette + presets;
    // yazi's `,` chords have no engine, so this is the refugee path)
    cycleSort(): void;
    reverseSort(): void;
    toggleViewMode(): void;
    zoomTiles(dir: number): void;
  };
  // --- panes / layout ---
  panes: {
    toggleDualPane(): void;
    toggleSyncBrowsing(): void;
    splitPaneHorizontal(): void;
    splitPaneVertical(): void;
    closePane(): void;
    presetSingle(): void;
    presetTwoCol(): void;
    presetTwoRow(): void;
    presetThreePane(): void;
    switchPane(): void;
    focusPaneLeft(): void;
    focusPaneRight(): void;
    focusPaneUp(): void;
    focusPaneDown(): void;
  };
};

export const makeKeyRouter = (ctx: KeyRouterCtx) => {
  const { selection } = ctx;

  // sidebar keyboard focus — ONE explicit value: the keyboard is either in
  // the grid or on a place row. The old pair (a boolean "active" + a row
  // index) could disagree — "active" with NO row — and that combination
  // swallowed EVERY key (the sidebar handler returns true for anything).
  type SidebarFocus = { kind: "grid" } | { kind: "places"; index: number };
  let sidebarFocus: SidebarFocus = { kind: "grid" };
  // terminal-hint throttle: the "click the grid to leave" status shows once
  // per terminal focus visit, not on every swallowed keypress
  let termHintShown = false;
  // ctrl+c is copy, never quit (exitOnCtrlC:false) — hammering it is the
  // SIGINT habit, so the third consecutive copy key hints at the quit bind
  // once per streak; any other key resets the streak
  let copyQuitStreak = 0;
  let quitHintShown = false;

  // does this event match any configured bind for the action?
  const enterAlias = (name: string): string | null =>
    name === "enter" ? "return" : name === "return" ? "enter" : null;

  // one spec vs one event (parse + match + enter/return alias — OpenTUI
  // reports Enter as "return", kitty/legacy forms vary; accept both
  // spellings so alt+enter works whatever the parser emits)
  const matchSpec = (ev: KeyPressEvent, specText: string): boolean => {
    const spec = parseKeySpec(specText);
    if (!spec) return false;
    if (keyMatch(ev, spec)) return true;
    const alias = enterAlias(spec.name);
    return !!alias && keyMatch(ev, { ...spec, name: alias });
  };

  // parsed binds per action, cached on the config array they came from: a
  // remap installs a NEW array (settings commits copy), so identity is a sound
  // key and an unchanged bind list is parsed once, not once per keypress
  const specCache = new WeakMap<string[], KeySpec[]>();
  const specsOf = (action: KeyAction): KeySpec[] => {
    const binds = ctx.keybinds(action);
    if (!binds?.length) return [];
    let specs = specCache.get(binds);
    if (!specs) {
      specs = [];
      for (const specText of binds) {
        const spec = parseKeySpec(specText);
        if (!spec) continue;
        specs.push(spec);
        // OpenTUI reports Enter as "return", kitty/legacy forms vary: accept
        // both spellings so alt+enter works whatever the parser emits
        const alias = enterAlias(spec.name);
        if (alias) specs.push({ ...spec, name: alias });
      }
      specCache.set(binds, specs);
    }
    return specs;
  };

  const hit = (ev: KeyPressEvent, action: KeyAction): boolean => {
    for (const spec of specsOf(action)) if (keyMatch(ev, spec)) return true;
    return false;
  };

  // directional match for menu/sidebar contexts: plain and shift-extend binds
  // both steer the cursor there (shift+down while sidebar-focused moves sidebar
  // focus — it must not leak into a grid extend). Grid nav itself stays strict
  // (move* only; extend has its own branch).
  const hitDir = (ev: KeyPressEvent, plain: KeyAction, extend: KeyAction): boolean => hit(ev, plain) || hit(ev, extend);

  // does this event match any of the plugin's effective binds?
  const hitBinds = (ev: KeyPressEvent, binds: string[]): boolean => {
    for (const specText of binds) if (matchSpec(ev, specText)) return true;
    return false;
  };

  const setSidebarFocus = (idx: number): boolean => {
    // an out-of-range index is REJECTED: the focus stays where it was.
    if (idx < 0 || idx >= ctx.sidebar.placesHost.length) return false;
    sidebarFocus = { kind: "places", index: idx };
    ctx.sidebar.normalizePlaces();
    return true;
  };

  const leaveSidebarToGrid = () => {
    // the row index goes WITH the focus — there is no "focused on nothing"
    sidebarFocus = { kind: "grid" };
    ctx.sidebar.normalizePlaces();
  };

  const extendFromAnchor = (next: number): void => {
    // resolve once: the anchor is seeded when unset, then reused for the range
    // (the original re-read it here and asserted non-null)
    const anchor = selection.selAnchor() ?? (selection.focusIdx() >= 0 ? selection.focusIdx() : 0);
    selection.setSelAnchor(anchor);
    if (next === selection.focusIdx() || next < 0 || next >= selection.focusKeys().length) return;
    selection.selectTileAt(next, true);
    selection.selectRange(anchor, next);
    selection.updateSelectionStatusReal();
    void ctx.render.preview();
  };

  // --- Precedence stages below: each returns true when it consumes the event.
  // Order is load-bearing (capture > terminal > quit/restart > prompt >
  // go-to-folder > bulk-rename > conflict > yes/no > rename > props > esc-menu >
  // path-edit > file menu > search > quicklook > columns > toolbar-edit >
  // specifics (preGrid) > sidebar > grid > actions) —
  // do not reorder; mirrors the module header. ---

  // Modal layers swallow everything while open (mostly mouse-driven dialogs).
  // true modals that keep their keys even above the pick overlay: floats
  // policy normally prevents modal+pick coexistence (opening one dismisses
  // the other), but a confirm opened over pick — or any open race — must not
  // leave esc dead. Called BEFORE the pick branch; handleModalKeys delegates.
  const handleOverlayModalKeys = (ev: KeyPressEvent): boolean => {
    // text prompt above everything (incl. pick): its Input owns typing, the
    // router just delegates keys and swallows the rest
    if (ctx.prompt.isOpen()) {
      ctx.prompt.handleKey(ev);
      return true;
    }
    // go-to-folder popup: same Input-native typing rule as prompt
    if (ctx.goToFolder.isOpen()) {
      ctx.goToFolder.handleKey(ev);
      return true;
    }
    // bulk-rename modal: Textarea owns typing, esc closes (alt+enter reaches
    // the textarea's native submit binding through the same dispatch)
    if (ctx.bulkRename.isOpen()) {
      ctx.bulkRename.handleKey(ev);
      return true;
    }
    // override/conflict modal: esc = skip; ←/→ (or moveLeft/Right) move the
    // Replace/Keep both/Skip cursor, openSelected activates it. Everything
    // else swallowed.
    if (ctx.conflict.isOpen()) {
      if (ev.name === "escape") ctx.conflict.closeConflict("skip");
      else if (hitDir(ev, "moveLeft", "extendLeft")) ctx.conflict.moveFocus(-1);
      else if (hitDir(ev, "moveRight", "extendRight")) ctx.conflict.moveFocus(1);
      else if (hit(ev, "openSelected")) ctx.conflict.submit();
      return true;
    }
    // yes/no confirm: esc = No, arrows move the No/Yes cursor (focus starts
    // on No so a stray Enter is safe), openSelected activates it
    if (ctx.yesNo.isOpen()) {
      if (ev.name === "escape") ctx.yesNo.close();
      else if (hitDir(ev, "moveUp", "extendUp") || hitDir(ev, "moveLeft", "extendLeft")) ctx.yesNo.moveFocus(-1);
      else if (hitDir(ev, "moveDown", "extendDown") || hitDir(ev, "moveRight", "extendRight")) ctx.yesNo.moveFocus(1);
      else if (hit(ev, "openSelected")) ctx.yesNo.submit();
      return true;
    }
    // inline rename: the focused Input consumes typing; swallow everything
    // else so arrows/shortcuts don't move grid focus mid-edit (esc/enter
    // handled at the source via handleKeyPress / "enter")
    if (ctx.rename.isActive()) return true;
    // floating properties dialog: esc/openSelected closes, else swallowed.
    // A cursor popup (the permission menu) can be open ABOVE it — the topmost
    // layer owns esc/arrows/enter (floats policy: closing props takes the
    // popup with it, but closing the popup must not close props).
    if (ctx.props.isOpen()) {
      if (ctx.fileMenu.state() && handleFileMenuKeys(ev)) return true;
      if (ev.name === "escape" || hit(ev, "openSelected")) ctx.props.close();
      return true;
    }
    return false;
  };

  const handleModalKeys = (ev: KeyPressEvent): boolean => {
    if (handleOverlayModalKeys(ev)) return true;
    if (ctx.escMenu.isOpen()) {
      if (ev.name === "escape") ctx.escMenu.closeMenu();
      else if (hitDir(ev, "moveUp", "extendUp")) ctx.escMenu.moveMenu(-1);
      else if (hitDir(ev, "moveDown", "extendDown")) ctx.escMenu.moveMenu(1);
      else if (hitDir(ev, "moveLeft", "extendLeft")) ctx.escMenu.adjustSelectedSetting(-1);
      else if (hitDir(ev, "moveRight", "extendRight")) ctx.escMenu.adjustSelectedSetting(1);
      else if (ev.name === "tab") ctx.escMenu.menuTab();
      else if (hit(ev, "toggleHelp")) ctx.escMenu.toggleHelp();
      else if (hit(ev, "openSelected")) ctx.escMenu.menuActivate();
      return true;
    }
    if (ctx.pathEdit.inputVisible() || ctx.pathEdit.mode()) {
      if (ev.name === "escape") ctx.pathEdit.exit();
      return true;
    }
    return false;
  };

  // File context menu: move*/openSelected navigate it (shared with the grid),
  // esc closes. A parent row's action fires on enter; its flyout opens on
  // right; while it is open, left/esc close it and up/down/enter act on it.
  // Returns true when the menu is open (it swallows all other keys while open).
  const stepFileMenu = (fmenu: NonNullable<ReturnType<KeyRouterCtx["fileMenu"]["state"]>>, delta: number): void => {
    const entries = fmenu.entries;
    const count = entries.length;
    if (count === 0) return;
    fmenu.idx = advanceCursor(fmenu.idx, delta, count, entries);
    fmenu.subIdx = null; // moving to another parent closes the flyout
    ctx.fileMenu.render();
  };
  const activateFileMenu = (fmenu: NonNullable<ReturnType<KeyRouterCtx["fileMenu"]["state"]>>): void => {
    const entries = fmenu.entries;
    if (fmenu.subIdx !== null) {
      ctx.fileMenu.activateSubmenu();
      return;
    }
    if (fmenu.idx < 0) return; // no cursor yet: enter is a no-op
    // parent rows are directly clickable — enter fires the action, → opens
    // the flyout for the variants
    entries[fmenu.idx]?.action();
  };
  const handleFileMenuKeys = (ev: KeyPressEvent): boolean => {
    const fmenu = ctx.fileMenu.state();
    if (!fmenu) return false;
    const entries = fmenu.entries;
    const inSub = fmenu.subIdx !== null;
    if (ev.name === "escape") {
      if (inSub) ctx.fileMenu.closeSubmenu();
      else ctx.fileMenu.close();
    } else if (hitDir(ev, "moveUp", "extendUp")) {
      if (inSub) ctx.fileMenu.moveSubmenu(-1);
      else stepFileMenu(fmenu, -1);
    } else if (hitDir(ev, "moveDown", "extendDown")) {
      if (inSub) ctx.fileMenu.moveSubmenu(1);
      else stepFileMenu(fmenu, 1);
    } else if (hitDir(ev, "moveRight", "extendRight")) {
      if (!inSub && entries[fmenu.idx]?.submenu) ctx.fileMenu.openSubmenu();
    } else if (hitDir(ev, "moveLeft", "extendLeft")) {
      if (inSub) ctx.fileMenu.closeSubmenu();
    } else if (hit(ev, "openSelected")) {
      activateFileMenu(fmenu);
    }
    return true;
  };

  // Type-to-search commit/cancel. Esc clears and openSelected commits; a
  // PRINTABLE key belongs to the focused Input (typing-to-filter) and is
  // swallowed here. Everything else — arrows, pages, file actions — falls
  // through to the normal chain so the grid still navigates while the box is
  // open. Returns true only when the search layer claims the event.
  const commitSearch = (): void => {
    // open the first folder match (dirs sort first in the filtered grid);
    // fall back to opening the first file match. The grid render is DEBOUNCED
    // 150ms after the first char, so a fast 2nd+ char + Enter can read a stale
    // pre-debounce listing — only open a match that still satisfies the query.
    const q = ctx.search.query().toLowerCase();
    const matchesQ = (k?: string): boolean => !q || !k || path.basename(k).toLowerCase().includes(q);
    // the cursor may have been walked to a specific match while the filter was
    // open — Enter opens THAT entry, not the first match
    const cursorKey = selection.focusKeys()[selection.focusIdx()];
    const cursorHit =
      cursorKey !== undefined && selection.tileRefs.has(cursorKey) && matchesQ(cursorKey) ? cursorKey : undefined;
    const firstDir = selection.focusKeys().find((key) => selection.tileRefs.get(key)?.isDir && matchesQ(key));
    const fallback = selection.focusKeys().find((key) => matchesQ(key));
    const targetKey = cursorHit ?? firstDir ?? fallback;
    const refs = targetKey !== undefined ? selection.tileRefs.get(targetKey) : undefined;
    if (targetKey && refs) {
      if (refs.isDir) ctx.nav.navigate(targetKey);
      else {
        ctx.nav.openFileDefault(targetKey);
        ctx.search.clear();
        void ctx.render.grid();
      }
    } else {
      ctx.search.clear();
      void ctx.render.grid();
    }
  };
  // a printable key feeds the focused search Input natively (multi-char names
  // like "space" are printable too); modifiers other than shift mean a chord
  // (kept for reference by the comment above; navigation handling decides).
  const handleSearchKeys = (ev: KeyPressEvent): boolean => {
    if (!ctx.search.visible()) return false;
    if (ev.name === "escape") {
      const had = !!ctx.search.query();
      ctx.search.clear();
      if (had) void ctx.render.grid();
      return true;
    }
    if (hit(ev, "openSelected")) {
      commitSearch();
      return true;
    }
    // only grid NAVIGATION falls through while the filter is open; every
    // other key (backspace = parentDir, delete = trash, undo chords, …) is
    // consumed so correcting a typo can never navigate or delete a file
    const NAV_ACTIONS = [
      "moveUp",
      "moveDown",
      "moveLeft",
      "moveRight",
      "pageUp",
      "pageDown",
      "firstItem",
      "lastItem",
      "extendUp",
      "extendDown",
      "extendLeft",
      "extendRight",
    ] as const;
    if (NAV_ACTIONS.some((a) => hit(ev, a))) return false;
    return true;
  };

  // quicklook float open: esc closes it and the scroll keys drive its body
  // instead of the grid (left/right still move the grid). Everything else
  // falls through on purpose — the overlay is non-modal.
  const handleQuicklookKeys = (ev: KeyPressEvent): boolean => {
    if (!ctx.quicklook.isOpen()) return false;
    if (ev.name === "escape") {
      ctx.quicklook.close();
      return true;
    }
    if (hit(ev, "moveUp")) {
      ctx.quicklook.scroll(-1);
      return true;
    }
    if (hit(ev, "moveDown")) {
      ctx.quicklook.scroll(1);
      return true;
    }
    if (hit(ev, "pageUp")) {
      ctx.quicklook.page(-1);
      return true;
    }
    if (hit(ev, "pageDown")) {
      ctx.quicklook.page(1);
      return true;
    }
    return false;
  };

  // Extend binds grow the selection from the anchor instead of moving it
  // (defaults: shift+arrows). An empty listing is a no-op; the bind still
  // consumes the key (the extend stage returns true on the bind match).
  const extendBy = (next: number): void => {
    if (!selection.focusKeys().length) return;
    if (selection.selAnchor() === null) selection.setSelAnchor(selection.focusIdx() >= 0 ? selection.focusIdx() : 0);
    extendFromAnchor(next);
  };
  const activateSidebarPlace = (): void => {
    if (sidebarFocus.kind !== "places") return;
    const rec = ctx.sidebar.placesHost[sidebarFocus.index];
    if (!rec) return;
    ctx.fileMenu.close();
    // the keyboard leaves the sidebar with the focus
    sidebarFocus = { kind: "grid" };
    const target =
      rec.place.scheme === "recent" ? RECENT_URI : rec.place.scheme === "starred" ? STARRED_URI : rec.place.path;
    if (rec.place.action === "connect") ctx.fileops.connectServer();
    else if (target) ctx.nav.navigate(target);
    else if (rec.place.networkUri) ctx.fileops.connectServer(rec.place.networkUri);
    else if (rec.place.mountDevice) ctx.sidebar.mountDevice(rec.place.mountDevice);
  };

  // Sidebar keyboard focus (entered via moveLeft at the grid edge).
  // Returns true while sidebar focus is active (it swallows all keys). Esc
  // leaves the sidebar (and is consumed here — it must not fall through to the
  // esc-menu opener); left/right hand focus back to the grid without touching
  // the selection.
  const handleSidebarKeys = (ev: KeyPressEvent): boolean => {
    if (sidebarFocus.kind !== "places") return false;
    const idx = sidebarFocus.index;
    // the sidebar may disappear while it owns keyboard focus (ctrl+b toggle,
    // hover-drawer collapse): never keep driving an invisible place cursor
    if (!ctx.sidebar.visible()) {
      leaveSidebarToGrid();
      return false;
    }
    if (ev.name === "escape") leaveSidebarToGrid();
    else if (hitDir(ev, "moveUp", "extendUp")) setSidebarFocus(idx - 1);
    else if (hitDir(ev, "moveDown", "extendDown")) setSidebarFocus(idx + 1);
    else if (hitDir(ev, "moveLeft", "extendLeft") || hitDir(ev, "moveRight", "extendRight")) {
      leaveSidebarToGrid();
      selection.ensureCursor();
    } else if (hit(ev, "openSelected")) activateSidebarPlace();
    return true;
  };

  // Start type-to-search: re-arm the [ui] knob for THIS run and say so. The
  // yazi preset ships it off, so the action is also the way back on.
  const runStartSearch = (): void => {
    ctx.search.enable();
    ctx.notify("type-to-search on · type to filter, esc clears", "search", "info");
  };

  const openFocusedTile = (): void => {
    if (selection.focusIdx() < 0) return;
    const key = selection.focusKeys()[selection.focusIdx()];
    const refs = key !== undefined ? selection.tileRefs.get(key) : undefined;
    if (key && refs) ctx.nav.openPath(key, refs.isDir);
  };

  // sidebar keyboard focus is only enterable while the sidebar is on screen
  // (a hidden sidebar would paint a keyboard cursor nowhere)
  const enterSidebarFromGrid = (): boolean => {
    if (!ctx.sidebar.visible()) return false;
    // an EMPTY sidebar cannot take the focus: entering it would swallow
    // every key with nowhere to go, so the keyboard stays in the grid
    if (ctx.sidebar.placesHost.length === 0) return false;
    const selRec = ctx.sidebar.placesHost.findIndex((place) => place.selected);
    const pressedKey = selection.focusIdx() >= 0 ? selection.focusKeys()[selection.focusIdx()] : undefined;
    if (pressedKey !== undefined) {
      const pressedRef = selection.tileRefs.get(pressedKey);
      if (pressedRef && !pressedRef.selected) selection.setTileVisual(pressedKey, TileVisual.Rest);
    }
    return setSidebarFocus(selRec >= 0 ? selRec : 0);
  };

  const doShowProps = (): void => {
    const sel = selection.selPaths();
    if (sel.length) ctx.props.open(sel.map((s) => s.path));
    else if (!ctx.nav.isVirtualCwd()) ctx.props.open([ctx.state.cwd]);
  };
  const doParentDir = (): void => {
    // an archive location has a real parent chain: up walks the member dirs,
    // then leaves the archive at its root ("" = not an archive)
    const up = archiveParent(ctx.state.cwd);
    if (up) {
      ctx.nav.navigate(up);
      return;
    }
    // virtual views have no fs parent (path.resolve would shred the URI)
    if (ctx.nav.isVirtualCwd()) {
      ctx.nav.navigate(ctx.nav.home);
      return;
    }
    const cwd = path.resolve(ctx.state.cwd);
    const parent = path.dirname(cwd);
    if (parent !== cwd) ctx.nav.navigate(parent);
  };
  const doTrash = (): void => {
    const selected = selection.selPaths();
    if (!selected.length) return;
    if (ctx.fileops.inTrashView()) {
      // no cursor coords in a keybind — the confirm dialog is a centered modal
      ctx.fileops.confirmDeleteForever(selected.map((item) => item.path));
    } else ctx.fileops.trashPaths(selected.map((item) => item.path));
  };
  const doRenameOrRestore = (): void => {
    const selected = selection.selPaths();
    if (!selected.length) return;
    // in the trash rename restores instead — single-only (bulk rename is an
    // fs rename, not a trashinfo restore)
    if (ctx.fileops.inTrashView()) {
      if (selected.length === 1) ctx.fileops.restoreFromTrash(selected.map((item) => item.path));
      return;
    }
    if (selected.length > 1) {
      ctx.fileops.startBulkRename(selected.map((item) => item.path));
      return;
    }
    const only = selected[0];
    if (only) ctx.fileops.startInlineRename(only.path);
  };
  const doCopy = (): void => {
    const selected = selection.selPaths();
    if (selected.length) ctx.fileops.setClipboard("copy", selected);
  };
  const doDuplicate = (): void => {
    const selected = selection.selPaths();
    if (!selected.length) return;
    // no fs destination in virtual views (cwd is a URI), no duplicate in trash
    if (ctx.nav.isVirtualCwd() || ctx.fileops.inTrashView()) {
      ctx.notify("Can't duplicate here", "duplicate", "error");
      return;
    }
    ctx.fileops.duplicate(selected.map((s) => s.path));
  };
  const doCut = (): void => {
    const selected = selection.selPaths();
    if (selected.length) ctx.fileops.setClipboard("cut", selected);
  };
  const doPaste = (): void => {
    // virtual views and the trash aren't paste targets — say so instead of
    // swallowing the key (pasteSmart itself guards Trash/files too)
    if (ctx.nav.isVirtualCwd() || ctx.fileops.inTrashView()) {
      ctx.notify("Can't paste here", "paste", "error");
      return;
    }
    ctx.fileops.pasteSmart(ctx.state.cwd);
  };
  // --- ONE context-aware nav dispatch, shared by the palette runs and (via
  // the stages) the keypress path ---
  type Dir = "up" | "down" | "left" | "right";
  // who owns a nav step right now — ONE resolver: the palette runs have no key
  // event, so they must re-walk the context order the keypress chain walks
  // (file menu > esc menu > search > sidebar > grid). The keypress path
  // reaches these dispatchers with the higher layers already resolved.
  type NavOwner =
    | { kind: "fileMenu"; fmenu: NonNullable<ReturnType<KeyRouterCtx["fileMenu"]["state"]>> }
    | { kind: "escMenu" }
    | { kind: "search" }
    | { kind: "sidebar" }
    | { kind: "grid" };
  const navOwner = (): NavOwner => {
    const fmenu = ctx.fileMenu.state();
    if (fmenu) return { kind: "fileMenu", fmenu };
    if (ctx.escMenu.isOpen()) return { kind: "escMenu" };
    if (ctx.search.visible()) return { kind: "search" };
    if (sidebarFocus.kind === "places") return { kind: "sidebar" };
    return { kind: "grid" };
  };
  const navDir = (dir: Dir): void => {
    const owner = navOwner();
    if (owner.kind === "fileMenu") {
      const { fmenu } = owner;
      if (dir === "left") {
        if (fmenu.subIdx !== null) ctx.fileMenu.closeSubmenu();
        return;
      }
      if (dir === "right") {
        if (fmenu.subIdx === null && fmenu.entries[fmenu.idx]?.submenu) ctx.fileMenu.openSubmenu();
        return;
      }
      const delta = dir === "up" ? -1 : 1;
      if (fmenu.subIdx !== null) ctx.fileMenu.moveSubmenu(delta);
      else stepFileMenu(fmenu, delta);
      return;
    }
    if (owner.kind === "escMenu") {
      if (dir === "up") ctx.escMenu.moveMenu(-1);
      else if (dir === "down") ctx.escMenu.moveMenu(1);
      else ctx.escMenu.adjustSelectedSetting(dir === "left" ? -1 : 1);
      return;
    }
    if (owner.kind === "sidebar") {
      const idx = sidebarFocus.kind === "places" ? sidebarFocus.index : 0;
      if (dir === "up") setSidebarFocus(idx - 1);
      else if (dir === "down") setSidebarFocus(idx + 1);
      else {
        leaveSidebarToGrid();
        selection.ensureCursor();
      }
      return;
    }
    // grid (and an open search box: arrows keep walking the filtered grid)
    if (dir === "up") {
      selection.moveFocus(0, -1);
      return;
    }
    if (dir === "down") {
      selection.moveFocus(0, 1);
      return;
    }
    if (dir === "right") {
      selection.moveFocus(1, 0);
      return;
    }
    // left at the grid edge hands the keyboard to the sidebar instead
    const atLeftEdge = selection.focusIdx() === -1 || selection.focusIdx() % selection.colsAtBuild() === 0;
    if (atLeftEdge || selection.focusKeys().length === 0) enterSidebarFromGrid();
    else selection.moveFocus(-1, 0);
  };
  const navOpen = (): void => {
    const owner = navOwner();
    if (owner.kind === "fileMenu") activateFileMenu(owner.fmenu);
    else if (owner.kind === "escMenu") ctx.escMenu.menuActivate();
    else if (owner.kind === "search") commitSearch();
    else if (owner.kind === "sidebar") activateSidebarPlace();
    else openFocusedTile();
  };
  // extend binds grow the selection from the anchor instead of moving it
  // (defaults: shift+arrows)
  const extendDir = (dir: Dir): void => {
    if (!selection.focusKeys().length) return;
    const focus = selection.focusIdx();
    if (dir === "up") extendBy(focus < 0 ? 0 : focus - selection.colsAtBuild());
    else if (dir === "down") extendBy(focus < 0 ? 0 : focus + selection.colsAtBuild());
    else if (dir === "left") {
      if (focus > 0) extendFromAnchor(focus - 1);
    } else if (focus < selection.focusKeys().length - 1) extendFromAnchor(focus + 1);
  };

  const labelOf = (action: KeyAction): string => KEY_SCHEMA.find((r) => r.action === action)?.label ?? action;

  // --- Action table: THE registry. Each row is one command (the palette runs
  // its `run`, see commands()), one keypress target, and the policy the
  // dispatcher used to encode as guards: which precedence stage owns it,
  // whether autorepeat may re-fire it, whether it needs a selection.
  // Rows are grouped by stage; inside a stage the row order is the tie-break
  // for two actions bound to one key. ---
  type Stage = "root" | "preGrid" | "extend" | "grid" | "parentDir" | "globals" | "tabs" | "fileOps";
  type ActionRow = {
    action: KeyAction;
    run: () => void;
    stage: Stage;
    // held-key autorepeat: fs work and toggles must never queue on repeat
    allowRepeat?: boolean;
    // the bind matches, but the action no-ops without a selection
    requiresSelection?: boolean;
    // side effect of the bind MATCH itself, before the guards above apply
    onMatch?: () => void;
  };

  // third consecutive copy key hints at the quit bind once per streak (the
  // SIGINT habit); routeKey resets the streak on any key that is not a copy
  const bumpCopyStreak = (): void => {
    copyQuitStreak++;
    if (copyQuitStreak < 3 || quitHintShown) return;
    quitHintShown = true;
    const quitBinds = ctx.keybinds("quit").join(" ") || "ctrl+q";
    ctx.notify(`ctrl+c copies · ${quitBinds} to quit`, "quit", "info");
  };

  const ACTION_TABLE: ActionRow[] = [
    // --- root: above every surface, even an open modal ---
    { action: "quit", run: () => ctx.quit(), stage: "root", allowRepeat: true },
    { action: "restart", run: () => ctx.restart(), stage: "root" },
    // --- preGrid: remappable chords grid nav would otherwise swallow (it
    // eats bare arrows/return regardless of modifiers, so alt+arrows and
    // alt+enter must dispatch first) ---
    { action: "histBack", run: () => ctx.nav.goBack(), stage: "preGrid" },
    { action: "histForward", run: () => ctx.nav.goFwd(), stage: "preGrid" },
    { action: "goHome", run: () => ctx.nav.navigate(ctx.nav.home), stage: "preGrid", allowRepeat: true },
    { action: "showProps", run: doShowProps, stage: "preGrid", allowRepeat: true },
    { action: "newFolder", run: () => ctx.fileops.startInlineCreate("folder"), stage: "preGrid" },
    { action: "newFile", run: () => ctx.fileops.startInlineCreate("file"), stage: "preGrid" },
    { action: "pathEdit", run: () => ctx.pathEdit.enter(), stage: "preGrid", allowRepeat: true },
    { action: "goToFolder", run: () => ctx.goToFolder.open(), stage: "preGrid" },
    { action: "togglePreview", run: () => ctx.settings.togglePreview(), stage: "preGrid" },
    { action: "toggleInfoSidebar", run: () => ctx.settings.toggleInfoSidebar(), stage: "preGrid" },
    { action: "toggleQuicklook", run: () => ctx.quicklook.toggle(), stage: "preGrid" },
    {
      action: "toggleSidebar",
      run: () => {
        if (sidebarFocus.kind === "places") leaveSidebarToGrid();
        ctx.sidebar.toggle();
      },
      stage: "preGrid",
    },
    { action: "nextTheme", run: () => ctx.settings.nextTheme(), stage: "preGrid" },
    { action: "nextKeymap", run: () => ctx.settings.nextKeymap(), stage: "preGrid" },
    { action: "openTerminal", run: () => ctx.terminal.open(), stage: "preGrid", allowRepeat: true },
    { action: "connectServer", run: () => ctx.fileops.connectServer(), stage: "preGrid", allowRepeat: true },
    { action: "toggleView", run: () => ctx.settings.toggleViewMode(), stage: "preGrid", allowRepeat: true },
    { action: "refresh", run: () => ctx.nav.refreshFolder(), stage: "preGrid" },
    { action: "cycleSort", run: () => ctx.settings.cycleSort(), stage: "preGrid" },
    { action: "reverseSort", run: () => ctx.settings.reverseSort(), stage: "preGrid" },
    { action: "zoomIn", run: () => ctx.settings.zoomTiles(1), stage: "preGrid", allowRepeat: true },
    { action: "zoomOut", run: () => ctx.settings.zoomTiles(-1), stage: "preGrid", allowRepeat: true },
    { action: "toggleDualPane", run: () => ctx.panes.toggleDualPane(), stage: "preGrid" },
    { action: "toggleSyncBrowsing", run: () => ctx.panes.toggleSyncBrowsing(), stage: "preGrid" },
    { action: "splitPaneHorizontal", run: () => ctx.panes.splitPaneHorizontal(), stage: "preGrid" },
    { action: "splitPaneVertical", run: () => ctx.panes.splitPaneVertical(), stage: "preGrid" },
    { action: "closePane", run: () => ctx.panes.closePane(), stage: "preGrid" },
    { action: "presetSingle", run: () => ctx.panes.presetSingle(), stage: "preGrid" },
    { action: "presetTwoCol", run: () => ctx.panes.presetTwoCol(), stage: "preGrid" },
    { action: "presetTwoRow", run: () => ctx.panes.presetTwoRow(), stage: "preGrid" },
    { action: "presetThreePane", run: () => ctx.panes.presetThreePane(), stage: "preGrid" },
    { action: "switchPane", run: () => ctx.panes.switchPane(), stage: "preGrid" },
    { action: "focusPaneLeft", run: () => ctx.panes.focusPaneLeft(), stage: "preGrid" },
    { action: "focusPaneRight", run: () => ctx.panes.focusPaneRight(), stage: "preGrid" },
    { action: "focusPaneUp", run: () => ctx.panes.focusPaneUp(), stage: "preGrid" },
    { action: "focusPaneDown", run: () => ctx.panes.focusPaneDown(), stage: "preGrid" },
    { action: "copyToOtherPane", run: () => ctx.fileops.copyToOtherPane(), stage: "preGrid" },
    { action: "moveToOtherPane", run: () => ctx.fileops.moveToOtherPane(), stage: "preGrid" },
    { action: "startSearch", run: () => runStartSearch(), stage: "preGrid", allowRepeat: true },
    { action: "editToolbar", run: () => ctx.toolbarEdit.toggle(), stage: "preGrid" },
    // --- extend: after the sidebar (which swallows everything while it owns
    // the keyboard), before grid nav ---
    { action: "extendUp", run: () => extendDir("up"), stage: "extend", allowRepeat: true },
    { action: "extendDown", run: () => extendDir("down"), stage: "extend", allowRepeat: true },
    { action: "extendLeft", run: () => extendDir("left"), stage: "extend", allowRepeat: true },
    { action: "extendRight", run: () => extendDir("right"), stage: "extend", allowRepeat: true },
    // --- grid: the 2D grid nav (columns view claims these before this stage) ---
    { action: "moveUp", run: () => navDir("up"), stage: "grid", allowRepeat: true },
    { action: "moveDown", run: () => navDir("down"), stage: "grid", allowRepeat: true },
    { action: "moveLeft", run: () => navDir("left"), stage: "grid", allowRepeat: true },
    { action: "moveRight", run: () => navDir("right"), stage: "grid", allowRepeat: true },
    { action: "openSelected", run: navOpen, stage: "grid", allowRepeat: true },
    { action: "pageUp", run: () => selection.pageBy(-1), stage: "grid", allowRepeat: true },
    { action: "pageDown", run: () => selection.pageBy(1), stage: "grid", allowRepeat: true },
    { action: "firstItem", run: () => selection.moveCursorTo(0), stage: "grid", allowRepeat: true },
    {
      action: "lastItem",
      run: () => selection.moveCursorTo(selection.focusKeys().length - 1),
      stage: "grid",
      allowRepeat: true,
    },
    // --- parentDir: after grid nav (backspace is not an arrow) ---
    { action: "parentDir", run: doParentDir, stage: "parentDir", allowRepeat: true },
    // --- globals: below type-to-search, above the file-operation block ---
    { action: "openMenu", run: () => ctx.escMenu.openMenu(), stage: "globals", allowRepeat: true },
    { action: "toggleHelp", run: () => ctx.escMenu.toggleHelp(), stage: "globals", allowRepeat: true },
    {
      action: "toggleHidden",
      run: () => {
        ctx.state.showHidden = !ctx.state.showHidden;
        void ctx.render.grid();
      },
      stage: "globals",
    },
    { action: "reloadPlaces", run: () => ctx.sidebar.reloadPlaces(), stage: "globals" },
    // --- tabs: kitty needs map no_op for ctrl+tab / ctrl+shift+tab — its
    // default next_tab/previous_tab eat the keys before they reach us ---
    { action: "newTab", run: () => ctx.tabs.newTab(), stage: "tabs", allowRepeat: true },
    { action: "closeTab", run: () => ctx.tabs.close(), stage: "tabs", allowRepeat: true },
    { action: "prevTab", run: () => ctx.tabs.prev(), stage: "tabs", allowRepeat: true },
    { action: "nextTab", run: () => ctx.tabs.next(), stage: "tabs", allowRepeat: true },
    // --- file operations: terminal autorepeat must never enqueue fs work.
    // Holding ctrl+d used to start one real copy per keypress until the native
    // renderer OOM'd (crash log: "Failed to create SyntaxStyle"). copy/cut
    // stay reachable on repeat (idempotent clipboard writes); rename is already
    // guarded by the inline-edit modal swallowing keys. ---
    { action: "selectAll", run: () => selection.selectAll(), stage: "fileOps", allowRepeat: true },
    { action: "toggleFocused", run: () => selection.toggleFocused(), stage: "fileOps", allowRepeat: true },
    { action: "invertSelection", run: () => selection.invertSelection(), stage: "fileOps", allowRepeat: true },
    { action: "trash", run: doTrash, stage: "fileOps", requiresSelection: true },
    {
      action: "renameOrRestore",
      run: doRenameOrRestore,
      stage: "fileOps",
      requiresSelection: true,
      allowRepeat: true,
    },
    {
      action: "copy",
      run: doCopy,
      stage: "fileOps",
      requiresSelection: true,
      allowRepeat: true,
      onMatch: bumpCopyStreak,
    },
    { action: "cut", run: doCut, stage: "fileOps", requiresSelection: true, allowRepeat: true },
    { action: "duplicate", run: doDuplicate, stage: "fileOps", requiresSelection: true },
    { action: "paste", run: doPaste, stage: "fileOps" },
    { action: "redo", run: () => ctx.fileops.redoLast(), stage: "fileOps", allowRepeat: true },
    { action: "undo", run: () => ctx.fileops.undoLast(), stage: "fileOps", allowRepeat: true },
  ];

  // rows grouped by stage once (table order survives inside each group)
  const STAGE_ROWS: Record<Stage, ActionRow[]> = {
    root: [],
    preGrid: [],
    extend: [],
    grid: [],
    parentDir: [],
    globals: [],
    tabs: [],
    fileOps: [],
  };
  for (const row of ACTION_TABLE) STAGE_ROWS[row.stage].push(row);

  // run one stage: its first row whose bind matches and passes its guards
  const runStage = (stage: Stage, ev: KeyPressEvent): boolean => {
    let selectedLen: number | null = null;
    for (const row of STAGE_ROWS[stage]) {
      if (!hit(ev, row.action)) continue;
      row.onMatch?.();
      if (ev.repeated === true && !row.allowRepeat) continue;
      if (row.requiresSelection) {
        selectedLen ??= selection.selPaths().length;
        if (selectedLen === 0) continue;
      }
      row.run();
      return true;
    }
    return false;
  };

  const SCHEMA_ORDER = new Map(KEY_SCHEMA.map((row, idx) => [row.action, idx]));

  // fresh titles/hints on every call so remaps apply without rebuilds. The
  // listing keeps KEY_SCHEMA (config) order: the rows are grouped by dispatch
  // stage and the palette must not inherit that grouping.
  const commands = (): Command[] =>
    [...ACTION_TABLE]
      .sort((a, b) => (SCHEMA_ORDER.get(a.action) ?? 0) - (SCHEMA_ORDER.get(b.action) ?? 0))
      .map(({ action, run }) => ({
        id: action,
        title: labelOf(action),
        hint: ctx.keybinds(action).join(" "),
        run,
      }));
  // A key tfm consumed must be marked handled so OpenTUI does NOT also hand it
  // to the focused renderable: a focused ScrollBox/ScrollBar turns arrows into
  // a 1/5-viewport self-scroll. EXCEPT while a focused editor owns typing —
  // there the router only DELEGATES, so marking the key handled would starve
  // the Input/EmbeddedTerminal. Snapshot BEFORE routing: a branch may close the
  // very surface it was decided on (esc clears the search box).
  const focusedEditorOwnsKeys = (): boolean =>
    ctx.prompt.isOpen() ||
    ctx.goToFolder.isOpen() ||
    ctx.bulkRename.isOpen() ||
    ctx.pick.isOpen() ||
    ctx.rename.isActive() ||
    ctx.search.visible() ||
    ctx.pathEdit.inputVisible() ||
    ctx.pathEdit.mode() ||
    ctx.terminal.ownsKeyboard();

  const handleKey = (ev: KeyPressEvent): void => {
    const keepForEditor = focusedEditorOwnsKeys();
    if (routeKey(ev) && !keepForEditor) ev.preventDefault?.();
  };
  const routeKey = (ev: KeyPressEvent): boolean => {
    const ctrl = !!ev.ctrl || !!ev.control;
    // keybind capture in the settings panel is the ONE state above quit:
    // recording ctrl+q must not quit the app mid-capture
    if (ctx.escMenu.captureKey(ev)) return true;
    // the embedded shell owns the keyboard while focused — even the quit and
    // restart chords belong to it (ctrl+q must reach a running REPL; quit stays
    // reachable once the terminal is left). Toast once per focus visit, not per
    // key, instead of dead-ending silently: users otherwise think the app hung.
    if (ctx.terminal.ownsKeyboard()) {
      if (!termHintShown) {
        termHintShown = true;
        ctx.notify("Terminal owns keyboard — click the grid to leave", "terminal", "info");
      }
      return true;
    }
    termHintShown = false;
    // any non-copy key ends the ctrl+c streak (and re-arms the quit hint);
    // the streak itself only advances on the copy row's onMatch, so keys
    // swallowed by modals/terminal/pick never count toward it
    if (!hit(ev, "copy")) {
      copyQuitStreak = 0;
      quitHintShown = false;
    }
    if (runStage("root", ev)) return true;
    // a true modal open above the pick overlay keeps its keys (see
    // handleOverlayModalKeys) — esc must reach a confirm opened over pick.
    if (handleOverlayModalKeys(ev)) return true;
    // pick overlay (command palette) open: it swallows everything below
    // (typing reaches its focused Input natively, like type-to-search)
    if (ctx.pick.isOpen()) {
      ctx.pick.handleKey(ev);
      return true;
    }
    if (handleModalKeys(ev)) return true;

    // file context menu open: arrows/enter navigate it, esc closes.
    // fileMenu.state() returns the LIVE state object — mutating fmenu.idx
    // below updates the menu module's state in place.
    if (handleFileMenuKeys(ev)) return true;
    if (handleSearchKeys(ev)) return true;
    if (handleQuicklookKeys(ev)) return true;

    // columns (Miller/Finder) view: claim arrows/enter/backspace BEFORE the
    // remapped-action stages so a backspace doesn't fire parentDir first
    if (ctx.columns.isActive() && ctx.columns.handleKey(ev)) return true;

    // toolbar editor (stage B3): same claim slot as columns — BEFORE the
    // remapped-action stages, because alt+left/right are histBack/histForward
    // binds and backspace is parentDir. Returns false when inactive, so a
    // non-editing router is byte-identical.
    if (ctx.toolbarEdit.isActive() && ctx.toolbarEdit.handleKey(ev)) return true;

    if (runStage("preGrid", ev)) return true;

    // sidebar focus swallows ALL keys — the one branch outside the stage
    // lists; it must precede extend, or shift+arrows would mutate the grid
    // selection while the sidebar is focused
    if (handleSidebarKeys(ev)) return true;
    if (runStage("extend", ev)) return true;
    if (runStage("grid", ev)) return true;
    if (runStage("parentDir", ev)) return true;

    // type-to-search catch-all: gated on the [ui] knob (the yazi preset
    // flips it off — bound bare keys already dispatched above regardless)
    if (
      ctx.search.enabled() &&
      !ctrl &&
      !ev.shift &&
      !ev.meta &&
      !ev.option &&
      !ev.super &&
      typeof ev.name === "string" &&
      ev.name.length === 1 &&
      /[a-z0-9._-]/i.test(ev.name)
    ) {
      ctx.search.begin(ev.name);
      return true;
    }

    if (runStage("globals", ev)) return true;
    if (runStage("tabs", ev)) return true;
    if (runStage("fileOps", ev)) return true;
    // --- plugin commands: LAST, after every core action — "core wins ties"
    // means a plugin defaultBind colliding with ctrl+t/ctrl+c/ctrl+z must NOT
    // swallow the core op. Nav keys (move*/openSelected) and structural keys
    // (esc-close/tab/type-to-search) preempt above too: validateKeybindSpec
    // accepts key NAMES like enter/arrows, so a plugin registering one is
    // shadowed silently by the core bind — remap the core bind to free the key.
    if (ctx.pluginCommands) {
      let cmds: ReturnType<typeof ctx.pluginCommands>;
      try {
        cmds = ctx.pluginCommands();
      } catch (err) {
        // a broken plugin (its command list throws) is a diagnostic, not a
        // silent swallow — route it through the same log path every other
        // plugin failure uses
        ctx.log(`plugin commands failed: ${err instanceof Error ? err.message : String(err)}`);
        return true;
      }
      for (const cmd of cmds) {
        if (cmd.binds.length && hitBinds(ev, cmd.binds)) {
          // invokeIsolated: async plugin runs must not reject unhandled.
          // The old () => {} error callback discarded every throw/rejection,
          // so a broken plugin produced zero diagnostics.
          invokeIsolated(
            () => cmd.run(),
            (err) => ctx.log(`plugin command ${cmd.id} failed: ${err instanceof Error ? err.message : String(err)}`),
          );
          return true;
        }
      }
    }
    return false;
  };

  return {
    handleKey,
    commands,
    // kb-focus highlight read by makeChrome
    sidebarActive: (): boolean => sidebarFocus.kind === "places",
    placeIdx: (): number => (sidebarFocus.kind === "places" ? sidebarFocus.index : -1),
    setSidebarFocus,
    leaveSidebarToGrid,
  };
};
