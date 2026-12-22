// --- I/O wiring, in the original wiring order: cwd watcher, the boot
// sequence, OSC 72 drag-and-drop (+ the XTSHIFTESCAPE request), and the
// resize repave. Everything renderer-coupled arrives as an injected step. ---

import { CliRenderEvents, Renderable } from "@opentui/core";
import { runBoot } from "../app/boot";
import { consumeRestartFlag } from "../app/restart";
import { buildBootOverlays } from "../ui/ui-boot-layout";
import { makeCwdWatcher } from "../fs/watcher";
import { isVirtualUri } from "../fs/uri";
import { isNetworkPath } from "../fs/network";
import { makeDnd72 } from "../dnd/dnd72";
import { resolveDragPath } from "../dnd/transfer-drag";
import { makeHitTargetAt } from "../dnd/hit-target";
import { machineId } from "../dnd/machine-id";
import { debounced } from "../lib/uiutil";
import { makeHoverDrawer } from "../ui/ui-hover-drawer";
import { gridDrag } from "../input/grid-input";
import { makeLeafRegistry, mergedMapFacade } from "../app/panes";
import { loadGlobs2 } from "../fs/filetype";
import type { PaneId } from "../app/layout";
import { loadSystemPlaces } from "../fs/places";
import { startMemHygiene, type NativeStatsReach } from "../app/mem-hygiene";
import { xtShiftEscapeFrame, kittyDeleteAllImages } from "../ui/ui-term";
import { configPath } from "../config/config";
import { describeKeybindConflicts } from "../config/config-schema";
import { debugLog, dlog, isDebug, DEBUG_LOG, DND_LOG } from "../app/log";
import type { CoreWiring } from "./core";
import type { ChromeWiring, FileopsWiring, GridFoundationWiring, GridWiring, NavWiring } from "./types";

// --- Live directory watching: external changes refresh the grid.
// Watch lifecycle lives in ./watcher (tested); the wiring supplies the live
// cwd/renaming/renderGrid getters (TDZ seam rule). ---
export const wireWatcher = (deps: {
  core: CoreWiring;
  getNav: () => NavWiring;
  getGridFoundation: () => GridFoundationWiring;
  getGrid: () => GridWiring;
}) => {
  const { core, getNav, getGridFoundation, getGrid } = deps;
  // one watcher per leaf; a closed pane's watcher is torn down (no inotify
  // handle leaks on splits/closes)
  const makeFor = (id: PaneId) =>
    makeCwdWatcher({
      cwd: () => core.panes.stateOf(id).cwd,
      // network (gvfs FUSE) mounts get no watcher: inotify over FUSE is
      // unreliable and can storm; the grid refreshes on navigation instead
      isVirtualCwd: () => {
        const cwd = core.panes.stateOf(id).cwd;
        return isVirtualUri(cwd) || isNetworkPath(cwd);
      },
      isRenaming: () => getGridFoundation().rename.isRenaming(),
      renderGrid: () => getGrid().renderPane(id),
      platform: process.platform,
      // our own diagnostic sinks: dlog appends on every mouse event and defaults
      // to /tmp/tfm-dnd.log — when that IS the cwd, each click would otherwise
      // full-rebuild the grid 200ms later (visible flash after every select)
      ignorePaths: () => [DND_LOG, DEBUG_LOG],
      // nav caches statSync by path to avoid SMB stalls; invalidate on every
      // raw fs event so an external change is never served stale
      clearStatCache: () => getNav().clearStatCache(),
    });
  const watchers = makeLeafRegistry(core.panes, makeFor, (w) => w.close());
  const syncCwdWatcher = (): void => {
    for (const w of watchers.values()) w.syncCwdWatcher();
  };
  return { syncCwdWatcher };
};

// --- Boot sequence (order + toast gating live in ./boot, tested): resolution
// wait, fixed nodes, globs2, session restore, places, first render, hygiene,
// search wiring. Fire-and-forget, exactly like the old flat wiring. ---
export const wireBoot = (deps: {
  core: CoreWiring;
  nav: NavWiring;
  chrome: ChromeWiring;
  gridFoundation: GridFoundationWiring;
  grid: GridWiring;
  fileops: FileopsWiring;
  bootStart: number;
  // an explicit CLI path suppresses session restore: the user asked for a
  // location, the saved session must not silently win
  skipSessionRestore?: boolean;
  // plugin UI slots mount into the boot layout (see app/boot.ts)
  mountSlots?: () => void;
  // cold-boot-only sidebar intro, played after the first renderAll (built in
  // wireChrome; a no-op unless [ui] sidebar-animation is on)
  playSidebarIntro?: () => void;
  // cold-boot-only top bar intro, played right after the sidebar intro (built
  // in wireChrome; a no-op unless [ui] topbar-animation is on)
  playTopbarIntro?: () => void;
  // system (terminal-adaptive) theme: resolves after the renderer answers
  // its first queries but before buildLayout bakes colors into the chrome
  // (built in wireSettings; a no-op unless [ui] follow-terminal is on)
  applyBootSystemTheme?: () => Promise<boolean>;
  // re-apply the hover drawer's panel states AFTER the boot layout mounts
  // (constructed pre-boot, its collapse writes hit no nodes yet — without
  // this, auto-hidden panels paint expanded while the grid is laid out
  // collapsed)
  afterLayout?: () => void;
}) => {
  const { core, nav, chrome, bootStart } = deps;
  runBoot({
    // boot: ONE full-budget wait — a terminal that answered nothing by then
    // never reports pixels (linux console/tmux), and the gate latches so no
    // later rebuild parks on it again (see makeResolutionGate)
    waitForResolution: () => core.resolutionGate.settle(),
    applyBootSystemTheme: () => deps.applyBootSystemTheme?.() ?? Promise.resolve(false),
    // restart child only: the waiting parent never destroyed, so its kitty
    // placements are still on screen under ours — delete-all once, first.
    // Fresh boots skip this so other programs' images are never nuked. The
    // flag is consumed (read+deleted) unconditionally, so a stale export can
    // neither misfire here nor leak into shells/children.
    isRestartChild: consumeRestartFlag(process.env),
    clearStaleImages: () => {
      try {
        process.stdout.write(kittyDeleteAllImages());
      } catch {}
    },
    mountSlots: deps.mountSlots,
    buildLayout: () => {
      // band rect + drag ghost (ids stay byte-identical; band gesture fns wired
      // here straight from grid-input). Pane columns + grid scrollers are built
      // by wiring/panes, so a split mounts the same widget a boot pane gets.
      buildBootOverlays({
        renderer: chrome.renderer,
        colors: core.colors,
        isTtyMode: core.isTtyMode,
      });
      // the hover drawer's construction-time collapse wrote to no nodes (they
      // only mount here) — re-apply its panel states now that they exist
      try {
        deps.afterLayout?.();
      } catch {}
    },
    loadGlobs2: () => loadGlobs2(),
    restoreSession: () => {
      if (!deps.skipSessionRestore) nav.restoreSession();
    },
    loadSystemPlaces: () => loadSystemPlaces(),
    renderAll: nav.renderAll,
    playSidebarIntro: () => deps.playSidebarIntro?.(),
    playTopbarIntro: () => deps.playTopbarIntro?.(),
    debugTrace: () => {
      debugLog(
        `terminal ${chrome.renderer.terminalWidth}x${chrome.renderer.terminalHeight} cwd=${process.cwd()} config=${configPath()}`,
      );
      nav.setStatusMsg(`debug: ${DEBUG_LOG}`);
    },
    launchToast: () => chrome.notify(`launched in ${Math.round(performance.now() - bootStart)} ms`),
    startHygiene: () =>
      startMemHygiene({
        // CliRenderer.lib is private with no public stats accessor — this
        // diagnostics-only reach stays narrowed to the one method we call
        // (see the seam note in ./mem-hygiene) instead of `any`
        allocatorStats: () => {
          try {
            return (chrome.renderer as unknown as NativeStatsReach).lib?.getAllocatorStats?.() ?? null;
          } catch {
            return null;
          }
        },
        debugLog: isDebug ? (msg) => debugLog(msg) : undefined,
      }),
    wireSearchInput: () => nav.wireSearchInput(),
    reportBootError: (name, err) => {
      // a throw here (native OOM during buildLayout, globs2 io, …) must not
      // leave a blank-but-alive TUI — report it and keep whatever rendered
      try {
        dlog(`boot ${name} failed: ${err instanceof Error ? (err.stack ?? err.message) : err}`);
        chrome.notify(`Startup step "${name}" failed`, "boot error", "error");
      } catch {}
    },
    isDebug,
    showLaunchTime: () => core.config.ui.showLaunchTime,
  })
    .then(() => {
      // hand-edited [keys] can bind one key twice — dispatch silently shadows
      // the loser (core order wins), so surface it once instead of never
      try {
        const text = describeKeybindConflicts(core.config);
        if (text) {
          dlog(`keybind conflicts: ${text}`);
          chrome.notify(`${text} — Settings → keys`, "keybind conflict");
        }
      } catch {}
      // a malformed config.toml used to silently collapse to defaults and get
      // overwritten by the next save; the broken copy is now alongside it
      try {
        const broken = core.brokenConfigNotice();
        if (broken) chrome.notify(broken, "config", "error");
      } catch {}
    })
    .catch(() => {}); // every step is guarded in ./boot; this catches the tail
};

// --- OSC 72 (kitty drag-and-drop): wire format per yazi's reference impl;
// the state machine (outgoing drags, incoming drops, self-drop routing) lives
// in ./dnd72, the byte-exact frames in ./osc72. Only the renderer-coupled
// hooks stay here: cell hit-testing, tile highlight and place hover. ---
export const wireDnd = (deps: {
  core: CoreWiring;
  nav: NavWiring;
  chrome: ChromeWiring;
  gridFoundation: GridFoundationWiring;
  grid: GridWiring;
  fileops: FileopsWiring;
}) => {
  const { core, nav, chrome, gridFoundation, grid, fileops } = deps;
  // drop-target tile resolution must find a tile in ANY pane; the merged live
  // map unions every live pane's tileRefs (pane-prefixed ids make them unique).
  const allTileRefs = mergedMapFacade(() => [...gridFoundation.selections.values()].map((s) => s.tileRefs));
  // terminal capability -> drag path. OSC 72 wins on kitty/ghostty (the
  // richest surface: external + self-drop + hover highlight); SGR mouse is
  // OpenTUI's universal drag surface and covers sixel/xterm; anything else
  // gets the fallback (press + hold -> pick up -> click a folder -> move).
  // The fallback seam is null on SGR/OSC-72 terminals so the grid's press
  // path stays byte-identical there. Capabilities arrive async (the
  // capabilities event), so re-resolve on every read — a terminal that
  // starts dumb and later answers XTVERSION must not stay in fallback.
  const fallbackDrag = (): { pickupMs(): number } | null =>
    resolveDragPath(chrome.renderer.capabilities) === "fallback"
      ? { pickupMs: () => core.config.ui.doubleClickMs }
      : null;
  const { enableDrops, disableDrops } = makeDnd72({
    log: (msg) => dlog(msg),
    writeFrame: (s) => {
      try {
        process.stdout.write(s);
      } catch {}
    },
    // cell -> drop target walk lives in ./hit-target (tested); the wiring
    // supplies the renderer-coupled hitTest + registry and the live place refs
    hitTargetAt: makeHitTargetAt({
      hitTest: (x, y) => chrome.renderer.hitTest(x, y),
      byNumber: (num) => Renderable.renderablesByNumber.get(num),
      placesHost: () => chrome.chrome.placesHost,
      tileRefs: allTileRefs,
      panesCwd: () => {
        // indexed by the pane NUMBER the hit-target parsed (0,1,2,…) — a
        // drop on a pane's empty background targets that pane's directory
        const out: string[] = [];
        for (const id of core.panes.leafIds()) {
          const m = /^p(\d+)$/.exec(id);
          out[m ? Number(m[1]) : 0] = core.panes.stateOf(id).cwd;
        }
        return out;
      },
    }),
    tileRefs: allTileRefs,
    setTileVisual: gridFoundation.selection.setTileVisual,
    hoverPlace: (p) => {
      const idx = chrome.chrome.placesHost.findIndex((pl: { place: { path?: string | null } }) => pl.place.path === p);
      if (idx >= 0) chrome.chrome.setMousePlace(idx);
    },
    clearHoverPlace: () => chrome.chrome.clearMousePlace(),
    // embedded terminal as a plain-drag self-drop target (pastes paths like
    // the internal ctrl+drag drop does — see ui-term's pastePaths/setDropCue)
    isTerminalOpen: () => fileops.terminal.isOpen(),
    hoverTerminal: (hot: boolean) => fileops.terminal.setDropCue(hot),
    pasteToTerminal: (paths: string[]) => fileops.terminal.pastePaths(paths),
    finishDrag: grid.finishDrag,
    escMenuOpen: () => core.floats.isOpen("escmenu"),
    fileMenuOpen: () => core.floats.isOpen("filemenu"),
    trashPaths: fileops.trash.trashPaths,
    moveInto: fileops.fileops.moveInto,
    runTransfer: fileops.fileops.runTransfer,
    cwd: () => core.state.cwd,
    virtualCwd: core.isVirtualCwd,
    inTrashView: core.inTrashView,
    setStatusMsg: nav.setStatusMsg,
    notify: chrome.notify,
    // memoized leaf: never throws (unknown ids degrade to ""), one ioreg spawn
    machineId,
    subscribeOsc: (cb) => chrome.renderer.subscribeOsc(cb),
  });
  enableDrops();
  // XTSHIFTESCAPE=1 (CSI > Ps s): ask the terminal (kitty, ghostty, xterm) to
  // forward shift+click instead of using it for native text selection.
  // Terminals that don't know the sequence ignore it; alt+click is the fallback.
  // (frame builder in ./ui-term; released on quit via the quit wiring)
  try {
    dlog("tx xtshiftescape on");
    process.stdout.write(xtShiftEscapeFrame(true));
  } catch {}
  return { enableDrops, disableDrops, fallbackDrag };
};

// --- resize: repave rasters and rebuild layout. The trailing debounce lives
// in ./lib/uiutil (debounced) — the same timing tenant ui-status uses; only
// the body differs (icon-queue reset first so every raster re-renders at the
// new cell pixels). ---
export const wireResize = (deps: {
  core: CoreWiring;
  nav: NavWiring;
  chrome: ChromeWiring;
  fileops: FileopsWiring;
  // an active gesture (mouse-resize drag, grid drag) must not repave tiles
  // under the cursor mid-drag — when busy, the resize reschedules itself via
  // setTimeout instead of running immediately
  busy?: () => boolean;
}) => {
  const { core, nav, chrome, fileops } = deps;
  const run = () => {
    core.slots.resetIconQueue();
    nav.renderAll();
    // live toasts sit at an absolute right edge / stacked top: a resize must
    // move them with the terminal instead of leaving them clipped or floating
    chrome.repositionToasts();
    // the VT node may have resized during renderAll; onTerminalResize only
    // fires when the node actually changes, so a resize that lands while the
    // host box is clipped/unchanged would leave the PTY on stale cols/rows.
    // Re-sync to the node's current cell size (no-op while closed).
    if (fileops.terminal.isOpen()) fileops.terminal.sync();
  };
  // ONE deferral timer shared by every busy fire: when it fires and the
  // gesture is still active it reschedules (busy is re-checked each time),
  // instead of repaving under the cursor; repeated debounce fires coalesce
  // into it rather than stacking independent timers that all run later.
  let deferred: ReturnType<typeof setTimeout> | null = null;
  const runOrDefer = (): void => {
    if (deferred !== null) {
      clearTimeout(deferred);
      deferred = null;
    }
    if (deps.busy?.()) {
      deferred = setTimeout(runOrDefer, 250);
      return;
    }
    run();
  };
  const onResize = debounced(150, runOrDefer);
  chrome.renderer.on(CliRenderEvents.RESIZE, onResize);
};

// --- Hover drawer: auto-hide/collapse panels until the mouse nears an edge.
// The panel policy + timelines live in ./ui-hover-drawer (pure decision fns
// are tested); the wiring supplies the live config/state getters and the
// suppression predicate (a drag to the edge must not pop the drawer). ---
export const wireHoverDrawer = (deps: {
  core: CoreWiring;
  chrome: ChromeWiring;
  fileops: FileopsWiring;
  gridFoundation: GridFoundationWiring;
  grid: GridWiring;
  // drag-resize in flight: two writers on one panel width would fight, so the
  // drawer stands down until the gesture commits (wired after the drawer)
  resizing?: () => boolean;
}) => {
  const { core, chrome, fileops, gridFoundation, grid } = deps;
  return makeHoverDrawer({
    renderer: chrome.renderer,
    byId: core.lookup.byId,
    ui: () => core.config.ui,
    terminalOpen: () => fileops.terminal.isOpen(),
    terminalFocused: () => fileops.terminal.ownsKeyboard(),
    blocked: () =>
      core.floats.depth() > 0 ||
      chrome.activeToolbar().pathEditMode() ||
      gridFoundation.rename.isRenaming() ||
      gridDrag.active ||
      (deps.resizing?.() ?? false),
    setEffectiveSidebar: (n) => {
      core.geometry.sidebarEff = n;
    },
    setEffectivePreview: (n) => {
      core.geometry.previewEff = n;
    },
    // a pane slide changes the columns the grid can fit; rebuild once on settle
    // (the drawer coalesces bursts) and keep the scroll offset so the view
    // doesn't jump to top
    onSettle: () => {
      const scroller = core.scrollerRef.current;
      const y = scroller?.scrollTop ?? 0;
      void grid.renderGrid().then(() => {
        try {
          if (scroller) scroller.scrollTop = y;
        } catch {}
        // reclaim the old tiles' native buffers now instead of waiting for the
        // 10s mem-hygiene poke (same mitigation as a theme flip)
        try {
          Bun.gc(false);
        } catch {}
      });
      // a preview that just EXPANDED was skipped while collapsed (visible()
      // gate) — render it now so it shows the focused file instead of blank
      void grid.renderPreview();
    },
    log: (msg) => dlog(msg),
  });
};
