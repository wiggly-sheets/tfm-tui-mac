// --- Keyboard wiring: the modal precedence chain router lives in ./keymap
// (capture > quit/restart > overlay-modals (prompt/bulk-rename/conflict/yes-no/rename/props) >
// pick > esc-menu > terminal > path-edit > file menu > search > sidebar >
// grid > actions — mirrored from its header) + sidebar kb-focus state + the
// generic pick overlay widget (api.ui.pick primitive) and the single-line
// prompt overlay (plugin git-URL entry). Last wiring step — everything it
// reads exists by now. ---

import type { KeyEvent } from "@opentui/core";
import type { KeyAction } from "../config/config-schema";
import type { KeyEventLike } from "../config/keyspec";
import { makeKeyRouter } from "../input/keymap";
import { makePick } from "../ui/ui-pick";
import { makePrompt } from "../ui/ui-prompt";
import { makeGoToFolder } from "../ui/ui-goto";
import type { QuicklookSession } from "../ui/ui-quicklook";
import { themePresetIdx } from "../ui/settings";
import { makeZoom } from "../ui/zoom";
import { THEME_PRESETS, loadUserThemes } from "../config/themes";
import {
  KEYMAP_PRESET_NAMES,
  PRESET_TYPE_TO_SEARCH,
  PRESET_VIEW_MODE,
  keymapPresetIdx,
  presetKeys,
} from "../config/keymap-presets";
import { cycleSortMode } from "../lib/sort";
import { currentViewSlot, nextViewSlot, setPluginViewId, viewCycle } from "../app/panes";
import { activeFacade } from "../app/panes";
import { leafIds, leafRectsOf, paneInDirection } from "../app/layout";
import { layoutPreset, type LayoutPresetId } from "../app/layout-presets";
import { clearListingsCache } from "../fs/listing";
import { loadSystemPlaces } from "../fs/places";
import { isAppBundle, isDarwin } from "../fs/darwin";
import { destroyChildren, errMessage } from "../lib/uiutil";
import { flattenPluginCommands, getPluginCommandBinds, isPluginEnabled } from "../plugins/plugin-api";
import { isVirtualUri } from "../fs/uri";
import { isTrashFilesDir } from "../fs/fsutil";
import { dlog } from "../app/log";
import type { Command } from "../lib/command";
import type { CoreWiring } from "./core";
import type { ChromeWiring, FileopsWiring, GridFoundationWiring, GridWiring, NavWiring, SettingsWiring } from "./types";
import type { PluginsWiring } from "./plugins";
import type { RethemeWiring } from "./settings";

// The bare binds [ui] vim merges on top of the selected preset. Kept at module
// scope so the removal decision is a pure, testable function (see
// vimOffChanges) instead of living only in the wiring closure.
export const VIM_BINDS: Array<[KeyAction, string]> = [
  ["parentDir", "h"],
  ["moveUp", "k"],
  ["moveDown", "j"],
  ["openSelected", "l"],
  ["openSelected", "o"],
];

const sameBinds = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const sb = [...b].sort();
  return [...a].sort().every((s, i) => s === sb[i]);
};

// which named preset owns the live table? The vim merge appends its five bare
// specs on top of the selected preset, so a strict equality check would call
// every merged table "custom". Ignoring specs the merge could have added (they
// are only ignored when the preset itself does NOT own them) keeps the preset
// identity while still rejecting a real hand edit.
const vimOwnedPreset = (keys: Partial<Record<KeyAction, string[]>>): (typeof KEYMAP_PRESET_NAMES)[number] | null => {
  for (const name of KEYMAP_PRESET_NAMES) {
    const table = presetKeys(name);
    const ok = (Object.keys(table) as KeyAction[]).every((action) => {
      const want = table[action] ?? [];
      const extras = VIM_BINDS.filter(([a]) => a === action).map(([, spec]) => spec);
      const live = (keys[action] ?? []).filter((spec) => want.includes(spec) || !extras.includes(spec));
      return sameBinds(live, want);
    });
    if (ok) return name;
  }
  return null;
};

// Which binds [ui] vim must drop when the toggle turns off. Only specs the vim
// merge added may go: a spec the SELECTED preset owns (the yazi table binds
// h/j/k/l/o) stays intact, so toggling vim off with the yazi preset is a no-op
// while the tfm preset loses its hjkl. Hand-edited tables keep the old
// remove-the-merge behavior.
export const vimOffChanges = (keys: Partial<Record<KeyAction, string[]>>): Partial<Record<KeyAction, string[]>> => {
  const preset = vimOwnedPreset(keys);
  const owned = preset ? presetKeys(preset) : null;
  const changed: Partial<Record<KeyAction, string[]>> = {};
  for (const [action, spec] of VIM_BINDS) {
    if (owned?.[action]?.includes(spec)) continue;
    // accumulate: openSelected carries two vim specs (l and o)
    const current = changed[action] ?? keys[action] ?? [];
    if (!current.includes(spec)) continue;
    changed[action] = current.filter((s) => s !== spec);
  }
  return changed;
};

export const wireKeymap = (deps: {
  core: CoreWiring;
  nav: NavWiring;
  chrome: ChromeWiring;
  gridFoundation: GridFoundationWiring;
  grid: GridWiring;
  fileops: FileopsWiring;
  settings: SettingsWiring;
  plugins: PluginsWiring;
  // the one quicklook session (built in index.ts, shared with wireGrid's preview)
  quicklookSession: QuicklookSession;
  getRetheme: () => RethemeWiring;
}) => {
  const { core, nav, chrome, gridFoundation, grid, fileops, settings, plugins, quicklookSession, getRetheme } = deps;
  // user themes append after the built-ins so nextTheme cycles through them
  // (settings.ts owns the boot warning for failed files; this is the cycle list)
  const presets = [...THEME_PRESETS, ...loadUserThemes().presets];
  const { state, floats } = core;
  const { byId } = core.lookup;

  // --- Zoom (ctrl+= / ctrl+-): the owner walks the grid ladder (one
  // proportional scale over the tile W/H + icon cells, so no axis runs past
  // its bound alone and a zoom-in/zoom-out round trip returns the exact
  // starting geometry). It reads the LIVE config — the patch is applied to
  // that config below, so the next step walks the level it just landed on. ---
  const zoom = makeZoom({
    viewMode: () => core.config.ui.viewMode,
    grid: () => ({
      tileWidth: core.config.ui.tileWidth,
      tileHeight: core.config.ui.tileHeight,
      iconCells: core.config.ui.iconCells,
    }),
    listRowHeight: () => core.config.ui.listRowHeight,
  });

  // --- Generic pick overlay (api.ui.pick): created before the router so the
  // interception branch closes over it directly; its item source reads the
  // merged core+plugin command list fresh on every open (remaps and plugin
  // contributions apply without rebuilds). coreCommands is backfilled after
  // the router exists — keypresses can't precede the wiring return. ---
  let coreCommands: () => Command[] = () => [];
  // Mouse pointer shapes (OSC 22): the single shared tty-guarded sink from
  // wireCore (see there for why per-cluster instances diverged).
  const setPointer = core.setPointer;
  const pick = makePick({
    renderer: () => chrome.renderer,
    byId,
    rootAdd: (node) => chrome.renderer.root.add(node),
    destroyChildren,
    stripSelectable: core.lookup.stripSelectable,
    colors: core.themeGet,
    uiStyle: () => core.config.ui.uiStyle,
    floats,
    escHintBtn: core.slots.escHintBtn,
    drainIconQueue: core.slots.drainIconQueue,
    commands: () => {
      // palette-only prefix: plugin-sourced entries carry their plugin name so
      // users can tell them apart from core commands. The file context menu
      // synthesizes operations separately (plugins.ts → menu-entries.ts) and
      // api.commands() stays untouched — only this palette path is prefixed.
      const plugCmds = plugins.plugins
        .filter(isPluginEnabled)
        .flatMap((p) => flattenPluginCommands([p]).map((c) => ({ ...c, title: `${p.name} · ${c.title}` })));
      const plugOps = plugins.pluginOperations().map((op) => ({
        id: op.id,
        title: `${op.plugin} · ${op.title}`,
        hint: "",
        run: () => op.run(gridFoundation.selection.selPaths().map((s) => s.path)),
      }));
      return [...coreCommands(), ...plugCmds, ...plugOps].map((c) => ({
        label: c.title,
        hint: c.hint || undefined,
        run: c.run,
      }));
    },
    onError: (err) => {
      const msg = `plugin command failed: ${errMessage(err)}`;
      dlog(msg);
      // a failing operation (palette half) must be visible, not just logged
      try {
        chrome.notify(msg, "plugins");
      } catch {}
    },
    setPointer,
  });

  // --- Single-line prompt overlay (plugin git-URL entry): same Input-native
  // typing rule as pick; the router delegates to it above pick so pasting a
  // URL never leaks keys into the grid or type-to-search. ---
  const prompt = makePrompt({
    renderer: () => chrome.renderer,
    byId,
    rootAdd: (node) => chrome.renderer.root.add(node),
    stripSelectable: core.lookup.stripSelectable,
    escHintBtn: core.slots.escHintBtn,
    drainIconQueue: core.slots.drainIconQueue,
    colors: core.themeGet,
    uiStyle: () => core.config.ui.uiStyle,
    floats,
    setPointer,
  });

  // --- Go to Folder popup (Shift+Cmd+G): path Input + live dir completion;
  // Enter jumps the ACTIVE pane, esc cancels. Reuses the path edit's rules
  // (see ../ui/ui-goto) and the shared modal scrim. ---
  const goToFolder = makeGoToFolder({
    renderer: () => chrome.renderer,
    byId,
    rootAdd: (node) => chrome.renderer.root.add(node),
    destroyChildren,
    stripSelectable: core.lookup.stripSelectable,
    escHintBtn: core.slots.escHintBtn,
    drainIconQueue: core.slots.drainIconQueue,
    colors: core.themeGet,
    uiStyle: () => core.config.ui.uiStyle,
    floats,
    cwd: () => core.state.cwd,
    home: core.home,
    navigate: nav.navigate,
    notify: chrome.notify,
    setPointer,
  });

  // --- Quick Look float (space-bar Quick Look): a NON-MODAL overlay that
  // previews the selection when the preview pane is hidden. The content is
  // painted by the preview module through the shared quicklook session, so
  // this wiring only builds the widget + routes its keys. ---
  const quicklook = quicklookSession.makeQuicklook({
    byId,
    rootAdd: (node) => chrome.renderer.root.add(node),
    stripSelectable: core.lookup.stripSelectable,
    colors: core.themeGet,
    uiStyle: () => core.config.ui.uiStyle,
    floats,
    termW: () => chrome.renderer.terminalWidth,
    termH: () => chrome.renderer.terminalHeight,
    previewWidth: () => core.config.ui.previewWidth,
    escHintBtn: core.slots.escHintBtn,
    drainIconQueue: core.slots.drainIconQueue,
    setPointer,
  });

  // Copy/move the active selection into the other pane's directory through the
  // same runTransfer path as every other transfer (conflict prompt, undo,
  // progress). Destination guards mirror pasteSmart's.
  const transferToOtherPane = (op: "copy" | "move"): void => {
    if (core.panes.leafIds().length < 2) {
      chrome.notify("Dual pane is off", op, "info");
      return;
    }
    const selected = gridFoundation.selection.selPaths();
    if (!selected.length) {
      chrome.notify(`Nothing to ${op}`, op, "info");
      return;
    }
    const dest = core.otherState().cwd;
    if (core.isVirtualCwd() || isVirtualUri(dest) || isTrashFilesDir(dest)) {
      chrome.notify(`Can't ${op} to the other pane`, op, "error");
      return;
    }
    void fileops.fileops.runTransfer(
      op,
      dest,
      selected.map((s) => s.path),
      `${op} to other pane`,
    );
  };

  // [ui] vim: merge the yazi preset's file-nav binds (h/j/k/l + o) onto the
  // live config. The yazi preset table IS the canonical vim set — arrows never
  // change (moveUp/Down/Left/Right keep their binds, and the yazi table keeps
  // them too). Re-running after a user remap re-owns the five keys (the yazi
  // switcher already behaves this way — a preset commit overwrites every bind);
  // any other hand edit is left untouched. No vim state machine: the binds ARE
  // the mode.
  // [ui] vim merge state — see applyVimBinds
  let applyingVim = false;
  // startSearch's session-only re-arm of the type-to-search catch-all (never
  // written to config: the yazi preset flips the knob off, "/" re-arms it for
  // THIS run and opens the search box)
  let sessionTypeToSearch = false;
  // persist = false at boot: apply the merge in memory, never rewrite config
  const applyVimBinds = (persist = true): void => {
    if (applyingVim) return; // applyConfig -> onConfigApplied -> applyVimBinds re-enters; no-op
    applyingVim = true;
    try {
      const vim = core.config.ui.vim;
      const yazi = presetKeys("yazi");
      const keys = core.config.keys;
      const changed: Partial<Record<KeyAction, string[]>> = {};
      if (vim) {
        for (const action of ["parentDir", "moveUp", "moveDown", "openSelected"] as KeyAction[]) {
          const want = yazi[action];
          if (want && !want.every((spec) => (keys[action] ?? []).includes(spec))) changed[action] = want;
        }
      }
      // vim off: drop the bare j/k/h/l/o that the vim mode added. A spec the
      // selected preset owns stays (yazi binds these itself; it must survive
      // the toggle), so the removal is decided by vimOffChanges.
      if (!vim) {
        Object.assign(changed, vimOffChanges(keys));
      }
      const any = Object.keys(changed).length > 0;
      if (!any) return;
      // route through the single applyConfig path so the merge is live (and,
      // when the user acted, persisted: the old direct mutation vanished on the
      // next save or survived a crash, and a GUI keybind commit would serialize
      // the merged binds permanently). Boot passes persist = false: starting
      // the app must not rewrite config.toml.
      getRetheme().applyConfig({ ...core.config, keys: { ...keys, ...changed } });
      if (persist) getRetheme().scheduleSaveConfig();
    } finally {
      applyingVim = false;
    }
  };

  // boot: [ui] vim on means the vim binds are already live before the first
  // keypress; applied in memory only (no save), the toggle or a remap persists
  applyVimBinds(false);

  // --- Layout preset items (toolbar): replace the whole pane tree. A pane that
  // would be DROPPED while holding more than one tab would lose those tabs, so
  // ask first (single-tab and empty panes drop silently, matching closePane).
  // shortcut: the guard treats only a multi-tab pane as at-risk user data; a
  // dropped pane's cwd/history is intentionally discarded, which is the point
  // of a preset. Revisit if per-pane state gains weight worth preserving.
  const applyLayoutPreset = (id: LayoutPresetId): void => {
    const tree = layoutPreset(id);
    const current = core.panes.leafIds();
    const next = leafIds(tree);
    const apply = (): void => {
      core.panes.setTree(tree);
      nav.renderAll();
    };
    const risky = current.filter((p) => !next.includes(p) && (nav.tabModels.get(p)?.list.length ?? 0) > 1);
    if (risky.length === 0) {
      apply();
      return;
    }
    const what = risky.length === 1 ? "1 pane" : `${risky.length} panes`;
    fileops.yesNo.confirm(`Close ${what} with open tabs?`, "Close panes", apply, true);
  };

  // directional pane focus (ctrl+alt+hjkl / remaps): nearest pane by geometry,
  // not document order — a stacked split steps down/up, a side-by-side one
  // left/right, and no direction wraps (tab cycles instead). Selection is
  // per-pane state, so a focus step never clears either pane's selection.
  const focusPaneIn = (dir: "up" | "down" | "left" | "right"): void => {
    if (core.panes.leafIds().length < 2) return;
    const w = chrome.renderer.terminalWidth - core.geometry.sidebarEff - core.geometry.previewEff;
    const rects = leafRectsOf(core.panes.tree, {
      x: 0,
      y: 0,
      w: Math.max(1, w),
      h: chrome.renderer.terminalHeight,
    });
    const next = paneInDirection(rects, core.panes.activeId, dir);
    if (!next) return;
    core.panes.setActiveId(next);
    nav.renderAll();
  };

  const keyRouter = makeKeyRouter({
    byId,
    state,
    keybinds: (action) => core.config.keys[action] ?? [],
    quit: nav.quitApp,
    restart: nav.restartApp,
    notify: chrome.notify,
    log: (msg) => dlog(msg),
    pluginCommands: () =>
      plugins.plugins
        .filter(isPluginEnabled)
        .flatMap((p) => p.commands.map((c) => ({ id: c.id, binds: getPluginCommandBinds(p, c.id), run: c.run }))),
    // layer-open reads go through floats — the single source of truth; the
    // close fns are the widgets' (they route back through floats themselves)
    conflict: {
      isOpen: () => floats.isOpen("conflict"),
      closeConflict: (p: "skip") => fileops.conflict.closeConflict(p),
      moveFocus: fileops.conflict.moveFocus,
      submit: fileops.conflict.submit,
    },
    yesNo: {
      isOpen: () => floats.isOpen("yesno"),
      close: fileops.yesNo.close,
      moveFocus: fileops.yesNo.moveFocus,
      submit: fileops.yesNo.submit,
    },
    pick: {
      isOpen: () => pick.isOpen(),
      handleKey: pick.handleKey,
    },
    prompt: {
      isOpen: () => prompt.isOpen(),
      handleKey: prompt.handleKey,
    },
    goToFolder: {
      isOpen: () => goToFolder.isOpen(),
      handleKey: goToFolder.handleKey,
      open: () => goToFolder.open(),
    },
    bulkRename: {
      isOpen: () => floats.isOpen("bulkrename"),
      handleKey: gridFoundation.bulkRename.handleKey,
    },
    escMenu: { ...settings.escMenu, isOpen: () => floats.isOpen("escmenu") },
    rename: { isActive: gridFoundation.rename.isRenaming },
    props: {
      isOpen: () => floats.isOpen("props"),
      close: grid.props.closeProps,
      open: grid.props.openProperties,
    },
    terminal: {
      ownsKeyboard: fileops.terminal.ownsKeyboard,
      open: () => fileops.terminal.openTerminalHere(),
    },
    selection: gridFoundation.selection,
    // columns (Miller/Finder) view: the active pane's renderer owns the
    // column-stack keyboard semantics. Resolved live so switching panes
    // hands keys to the new side without a rebuild.
    columns: activeFacade(() => grid.columnsRenderer(core.panes.activeId), {
      isActive: () => grid.columnsRenderer(core.panes.activeId).isActive(),
      handleKey: (ev: KeyEventLike) => grid.columnsRenderer(core.panes.activeId).handleKey(ev),
      renderColumns: () => grid.columnsRenderer(core.panes.activeId).renderColumns(),
    }),
    // toolbar editor (stage B3): edit mode + the palette drawer own esc/arrows.
    // chrome builds the editor with the strip; the router only delegates.
    toolbarEdit: {
      isActive: () => chrome.toolbarEditor.isActive(),
      handleKey: (ev: KeyEventLike) => chrome.toolbarEditor.handleKey(ev),
      toggle: () => chrome.toolbarEditor.toggle(),
    },
    quicklook: {
      isOpen: () => quicklook.isOpen(),
      close: () => quicklook.close(),
      scroll: (lines) => quicklook.scroll(lines),
      page: (dir) => quicklook.page(dir),
      toggle: () => quicklook.toggle(),
    },
    nav: {
      navigate: nav.navigate,
      goBack: nav.goBack,
      goFwd: nav.goFwd,
      openFileDefault: chrome.openFileDefault,
      // the router decides WHICH entry/key to act on; the fs + platform leaves
      // own HOW: a directory navigates (macOS .app bundles are directories on
      // disk that must LAUNCH — Finder semantics)
      openPath: (p, isDir) => {
        if (isDir && !(isDarwin() && isAppBundle(p))) {
          nav.navigate(p);
          return;
        }
        chrome.openFileDefault(p);
      },
      home: core.home,
      isVirtualCwd: core.isVirtualCwd,
      // reload the active folder from disk (bust the listing cache first, else
      // the TTL serves the same scan) then repaint
      refreshFolder: () => {
        clearListingsCache(core.state.cwd);
        nav.renderAll();
      },
    },
    search: {
      visible: () => !!byId(`tfm-${core.panes.activeId}-search`)?.visible,
      query: () => nav.activeSearch().getQuery(),
      clear: nav.clearSearch,
      begin: nav.beginTypeToSearch,
      // live knob read: [ui] type-to-search or this run's session re-arm
      enabled: () => core.config.ui.typeToSearch || sessionTypeToSearch,
      // startSearch re-arms the filter for THIS run only (the yazi preset leaves
      // it off) and opens/focuses the search box through the normal opener path.
      // Session-only on purpose: no applyConfig/scheduleSaveConfig, no config
      // write (a bare "/" must not permanently flip the user's knob).
      enable: () => {
        sessionTypeToSearch = true;
        if (!byId(`tfm-${core.panes.activeId}-search`)?.visible) nav.beginTypeToSearch("");
      },
    },
    pathEdit: {
      mode: () => chrome.activeToolbar().pathEditMode(),
      inputVisible: () => !!byId(`tfm-${core.panes.activeId}-path-input`)?.visible,
      enter: () => chrome.activeToolbar().enterPathEdit(),
      exit: () => chrome.activeToolbar().exitPathEdit(),
    },
    sidebar: {
      placesHost: chrome.chrome.placesHost,
      normalizePlaces: chrome.chrome.normalizePlaces,
      mountDevice: chrome.chrome.mountDevice,
      // live sidebar visibility ([ui] sidebar) — the router must not enter a
      // hidden sidebar; the hover drawer's collapsed width counts as hidden.
      visible: () => core.config.ui.sidebarVisible && core.geometry.sidebarEff > 0,
      // the drawer owns panel visibility/width, so the flip publishes through
      // applyConfig -> onConfigApplied -> hover.refresh() like every other knob
      toggle: () => {
        const ui = core.config.ui;
        getRetheme().commitUi({ sidebarVisible: !ui.sidebarVisible });
      },
      // reload the sidebar places from the platform (system mounts) then repaint
      reloadPlaces: () => {
        void loadSystemPlaces().then(() => nav.renderAll());
      },
    },
    render: {
      grid: grid.renderGrid,
      preview: grid.renderPreview,
      all: nav.renderAll,
    },
    fileMenu: {
      state: chrome.menu.fileMenuState,
      close: chrome.menu.closeFileMenu,
      render: chrome.menu.renderFileMenu,
      openSubmenu: chrome.menu.openSubmenu,
      closeSubmenu: chrome.menu.closeSubmenu,
      moveSubmenu: chrome.menu.moveSub,
      activateSubmenu: chrome.menu.activateSub,
    },
    tabs: {
      next: nav.nextTab,
      prev: nav.prevTab,
      newTab: nav.newTab,
      // the last tab close = quit, so it asks first too; a normal tab close is
      // the browser's reversible action and stays immediate.
      close: () => {
        const m = nav.tabModels.get(core.panes.activeId);
        if (!m) return;
        if (m.list.length === 1) {
          fileops.yesNo.confirm("Close the last tab and quit?", "Quit", nav.quitApp, true);
          return;
        }
        nav.closeTab();
      },
    },
    fileops: {
      inTrashView: core.inTrashView,
      confirmDeleteForever: fileops.confirmDeleteForever,
      trashPaths: fileops.trash.trashPaths,
      restoreFromTrash: fileops.trash.restoreFromTrash,
      startInlineRename: gridFoundation.rename.startInlineRename,
      startInlineCreate: gridFoundation.rename.startInlineCreate,
      startBulkRename: gridFoundation.startBulkRename,
      setClipboard: fileops.fileops.setClipboard,
      duplicate: (paths) => void fileops.fileops.duplicate(paths),
      pasteSmart: fileops.fileops.pasteSmart,
      undoLast: fileops.undo.undoLast,
      redoLast: fileops.undo.redoLast,
      connectServer: chrome.connectServer,
      copyToOtherPane: () => transferToOtherPane("copy"),
      moveToOtherPane: () => transferToOtherPane("move"),
    },
    settings: {
      // config flips go through the single applyConfig -> save path (same as
      // the settings GUI rows) so geometry repaints and persistence stay in sync
      togglePreview: () => {
        const ui = core.config.ui;
        getRetheme().commitUi({ previewEnabled: !ui.previewEnabled });
      },
      toggleInfoSidebar: () => {
        const ui = core.config.ui;
        getRetheme().commitUi({ infoSidebar: !ui.infoSidebar });
      },
      // theme cycler: hand-edited [theme] matches no preset (idx -1), so the
      // first press lands on the first preset, then the list wraps
      nextTheme: () => {
        const idx = themePresetIdx(presets, core.config.theme);
        const next = presets[(idx + 1) % presets.length];
        if (!next) return;
        getRetheme().applyConfig({
          ...core.config,
          ui: { ...core.config.ui },
          theme: { ...next.theme },
          keys: { ...core.config.keys },
        });
        getRetheme().scheduleSaveConfig();
        chrome.notify(next.name, "theme", "info");
      },
      // keymap cycler: hand-edited binds match no preset (idx -1), so the first
      // press lands on the first preset, then the list wraps. One batch commit
      // over [keys] + the type-to-search/view flips the preset row owns.
      nextKeymap: () => {
        const idx = keymapPresetIdx(core.config.keys);
        const names: string[] = [...KEYMAP_PRESET_NAMES];
        const next = names[(idx + 1) % names.length];
        if (next === undefined) return;
        const name = next as "tfm" | "yazi";
        getRetheme().applyConfig({
          ...core.config,
          ui: { ...core.config.ui, typeToSearch: PRESET_TYPE_TO_SEARCH[name], viewMode: PRESET_VIEW_MODE[name] },
          theme: { ...core.config.theme },
          keys: presetKeys(name),
        });
        getRetheme().scheduleSaveConfig();
        chrome.notify(
          name === "yazi"
            ? "yazi keymap on · list view, hjkl move, space toggles, q quits, / searches"
            : "tfm keymap on · grid view, type-to-search restored",
          "keymap preset",
          "info",
        );
      },
      // single-key sort cycle on the ACTIVE pane's state (same nautilus
      // semantics + renderGrid tail as the sort menu's pick)
      cycleSort: () => {
        const s = core.activeState();
        const next = cycleSortMode(s.sortBy);
        s.sortBy = next.sortBy;
        s.sortAsc = next.sortAsc;
        void grid.renderGrid();
      },
      // same-mode flip: the cycle picks a mode's natural direction, this one
      // reverses whatever the current mode sorts by (grid rebuild only — the
      // sort state is per-pane and neither key touches config)
      reverseSort: () => {
        const s = core.activeState();
        s.sortAsc = !s.sortAsc;
        void grid.renderGrid();
      },
      toggleViewMode: () => {
        const s = core.activeState();
        // cycle = core modes then every registered plugin view (app/panes owns
        // the order + the tty restriction). Selecting a plugin view clears the
        // core mode and vice versa, so viewModeFor stays the core fallback.
        const next = nextViewSlot(
          viewCycle(core.isTtyMode, plugins.pluginViews()),
          currentViewSlot(s, core.config.ui.viewMode, core.isTtyMode),
        );
        if (typeof next === "string") {
          setPluginViewId(s, null);
          s.viewMode = next;
        } else {
          setPluginViewId(s, next.pluginView);
        }
        void grid.renderGrid();
        // view mode decides the slider's visibility AND the view-cycle button's
        // icon — renderGrid (not renderAll) is this path's only repaint
        chrome.iconSlider.refresh();
        chrome.toolbarStrip.refresh();
      },
      zoomTiles: (dir) => {
        // the zoom owner walks the grid ladder — an empty patch means the zoom
        // is at its limit
        const patch = zoom.patch(dir);
        if (Object.keys(patch).length === 0) return;
        getRetheme().commitUi(patch);
      },
    },
    panes: {
      toggleDualPane: () => {
        const ui = core.config.ui;
        getRetheme().commitUi({ dualPane: !ui.dualPane });
        // applyConfig handles the repaint + its normalizePanes hook resets the
        // active pane when turning off
      },
      toggleSyncBrowsing: () => {
        const ui = core.config.ui;
        getRetheme().commitUi({ syncBrowsing: !ui.syncBrowsing });
      },
      splitPaneHorizontal: () => {
        core.panes.splitPane(core.panes.activeId, "h");
        nav.renderAll();
      },
      splitPaneVertical: () => {
        core.panes.splitPane(core.panes.activeId, "v");
        nav.renderAll();
      },
      // closing a pane / the last tab is irreversible (the pane's tabs go with
      // it; the last tab quits), so an open-tabs close asks first — the same
      // guard/wording the layout presets use.
      closePane: () => {
        if (core.panes.leafIds().length < 2) return;
        const active = core.panes.activeId;
        const apply = (): void => {
          core.panes.closePane(active);
          nav.renderAll();
        };
        if ((nav.tabModels.get(active)?.list.length ?? 0) > 1) {
          fileops.yesNo.confirm("Close 1 pane with open tabs?", "Close panes", apply, true);
          return;
        }
        apply();
      },
      presetSingle: () => applyLayoutPreset("preset-single"),
      presetTwoCol: () => applyLayoutPreset("preset-2col"),
      presetTwoRow: () => applyLayoutPreset("preset-2row"),
      presetThreePane: () => applyLayoutPreset("preset-3pane"),
      switchPane: () => {
        if (core.panes.leafIds().length < 2) return;
        core.panes.cyclePane(1);
        nav.renderAll();
      },
      // directional focus steps by GEOMETRY (nearest pane whose rect center lies
      // that way), not document order: a stacked split must step down/up and a
      // side-by-side one left/right, and no direction wraps (tab cycles instead).
      focusPaneLeft: () => focusPaneIn("left"),
      focusPaneRight: () => focusPaneIn("right"),
      focusPaneUp: () => focusPaneIn("up"),
      focusPaneDown: () => focusPaneIn("down"),
    },
  });

  coreCommands = () => keyRouter.commands();

  chrome.renderer.keyInput.on("keypress", (e: KeyEvent) => keyRouter.handleKey(e));

  return { keyRouter, pick, prompt, goToFolder, quicklook, applyVimBinds };
};
