// --- History navigation + session scheduling: pure state mutation on
// AppState.history/histIdx — rendering, search-clearing and menu-closing
// arrive as injected hooks (same seam as tabs.ts: no renderer, no state
// module). `state.cwd` is synced by the caller's renderAll, so navigate()
// only mutates history/histIdx and lets the repaint settle it. ---

import path from "node:path";
import { isVirtualUri } from "../fs/uri";
import { detectArchiveFormat } from "../fs/archive";
import { archiveUri } from "./archive-nav";
import type { SortMode } from "../lib/sort";
import { naturalAscFor } from "../lib/sort";
import type { Config } from "../config/config";
import type { ViewMode } from "../config/config-schema";
import type { Tab } from "./tabs";
import { debounced } from "../lib/uiutil";
import { readRestoredSession, saveSession, type SavedPane } from "../fs/session";
import type { PaneId } from "./layout";
import { debugLog } from "./log";

export type AppState = {
  cwd: string;
  history: string[];
  histIdx: number;
  showHidden: boolean;
  sortBy: SortMode;
  sortAsc: boolean;
  // one-shot: a launch FILE path (`tfm some/file.txt`) the first grid build
  // highlights, then clears (see ui-grid's rebuild tail)
  pendingSelect?: string | null;
  // per-pane view mode. Undefined = fall back to the global [ui] viewMode
  // default (the schema row's value, which persists across panes). The tty
  // console forces list/columns only (no icon tiles) — see viewModeFor.
  viewMode?: ViewMode;
};

// boot state: the start dir is its own one-entry history; sort seeds from
// [ui] sort-mode (default type), direction from its natural (the
// settings/menu own changes afterwards)
export const initialAppState = (
  config: Config,
  cwd: string = process.cwd(),
  pendingSelect: string | null = null,
): AppState => {
  const sortBy = (config.ui.sortMode ?? "type") as SortMode;
  return {
    cwd,
    history: [cwd],
    histIdx: 0,
    showHidden: config.ui.showHidden,
    sortBy,
    sortAsc: naturalAscFor(sortBy),
    viewMode: config.ui.viewMode,
    pendingSelect,
  };
};

type NavHooks = {
  renderAll: () => void;
  clearSearch: () => void;
  // close the inline path edit + any open file menu — navigate must leave no
  // transient UI pointing at the old folder (fires on every path, even no-ops)
  exitPathEdit: () => void;
  closeFileMenuIfOpen: () => void;
  // plugin event fan-out (optional; never throws into navigation)
  onNavigate?: (dir: string) => void;
  // sync browsing: when this pane enters a directory, the OTHER pane follows.
  // Optional — the wiring supplies it only when [ui] sync-browsing is on.
  // Fires AFTER the history push + renderAll, so the driven pane navigates
  // into a folder that is already recorded here.
  onSyncFollow?: (dir: string) => void;
};

export type NavFs = {
  isDir(p: string): boolean;
  isFile(p: string): boolean;
  clearStatCache?(): void;
};

export const makeNav = (state: AppState, hooks: NavHooks, io: NavFs) => {
  // fs predicates arrive from the wiring layer (node:fs stays out of app/).
  // The per-path archive cache lives in that seam closure, not here.
  const isDir = io.isDir;
  const isFile = io.isFile;
  const canBack = () => state.histIdx > 0;
  const canFwd = () => state.histIdx < state.history.length - 1;
  // history-button/back-key moves are navigations too — plugins watching
  // navigate must see them, not just navigate() calls.
  const step = (delta: number): void => {
    if (delta < 0 ? !canBack() : !canFwd()) return;
    state.histIdx += delta;
    hooks.renderAll();
    const dir = state.history[state.histIdx];
    if (dir !== undefined) emitNavigate(dir);
  };
  const goBack = (): void => step(-1);
  const goFwd = (): void => step(1);

  const pushHistory = (dir: string): void => {
    state.history = state.history.slice(0, state.histIdx + 1);
    state.history.push(dir);
    state.histIdx++;
  };

  const emitNavigate = (dir: string): void => {
    try {
      hooks.onNavigate?.(dir);
    } catch {}
  };

  const navigate = (dir: string) => {
    debugLog(`navigate -> ${dir}`);
    hooks.exitPathEdit();
    hooks.closeFileMenuIfOpen();
    // an archive file opens AS A FOLDER (the grid marks archive tiles as dirs,
    // so Enter and double-click land here); the resulting location is virtual
    // like recent:// and takes the same branch.
    const entered = !isVirtualUri(dir) && detectArchiveFormat(dir) && isFile(dir) ? archiveUri(dir) : dir;
    if (isVirtualUri(entered)) {
      if (entered === state.cwd) {
        hooks.renderAll();
        return;
      }
      pushHistory(entered);
      hooks.clearSearch();
      hooks.renderAll();
      emitNavigate(entered);
      hooks.onSyncFollow?.(entered);
      return;
    }
    let target: string;
    try {
      target = path.resolve(entered);
      if (!isDir(target)) return;
    } catch {
      return;
    }
    if (target === path.resolve(state.cwd)) {
      hooks.renderAll();
      return;
    }
    pushHistory(target);
    hooks.clearSearch();
    hooks.renderAll();
    emitNavigate(target);
    hooks.onSyncFollow?.(target);
  };

  return { canBack, canFwd, goBack, goFwd, navigate, clearStatCache: io.clearStatCache ?? (() => {}) };
};

// --- Session save/restore scheduling: each pane's tab list is written after
// the navigation settles (renderAll calls this); restore adopts every saved
// leaf at boot. Off unless [ui] restore-session = true. ---
type SessionSyncCtx = {
  paneTabs: () => SavedPane[];
  syncTabsFromState: () => void;
  adoptPaneTabs: (pane: PaneId, tabs: Tab[], activeTab: number) => void;
  // build a layout leaf for a restored id beyond the boot pair (p0/p1) so its
  // tabs have somewhere to land; optional — absent means p2+ tabs are adopted
  // into nothing (the caller owns the tree)
  ensurePane?: (id: PaneId) => void;
  adoptDefaultTabs: () => void;
  activePane: () => PaneId;
  setActivePane: (id: PaneId) => void;
  config: Config;
};

export const makeSessionSync = (ctx: SessionSyncCtx) => {
  const scheduleSaveSession = debounced(400, () => {
    ctx.syncTabsFromState();
    // no isVirtualCwd() guard: fs/session's reader sanitizes virtual tabs, matching quit
    void saveSession(ctx.paneTabs(), ctx.activePane()).catch(() => {});
  });

  const restoreSession = (): void => {
    if (!ctx.config.ui.restoreSession) return;
    const restored = readRestoredSession();
    if (restored) {
      // leaves for saved ids past the boot pair first, so every adoption below
      // lands in a pane that exists (sequential, default geometry — the tree
      // itself is in-memory only and its sizes are not persisted)
      for (const p of restored.panes) {
        if (p.id !== "p0" && p.id !== "p1") ctx.ensurePane?.(p.id);
      }
      for (const p of restored.panes) ctx.adoptPaneTabs(p.id, p.tabs, p.activeTab);
      // a session saved with another pane active must not leave input targeting
      // a hidden pane when dual pane is off
      ctx.setActivePane(ctx.config.ui.dualPane ? restored.activePane : "p0");
    } else {
      ctx.adoptDefaultTabs();
    }
  };

  return { scheduleSaveSession, restoreSession };
};
