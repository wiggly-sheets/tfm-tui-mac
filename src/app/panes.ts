// --- Pane helpers shared by the wiring layer. The pane SET lives in the
// layout tree (./layout: leaves p0..pN, one AppState each); this module holds
// the per-pane view state helpers and the active-pane facades, generic over
// the view type so it stays a leaf module with no dependency on nav.ts —
// nav.ts imports it, not the other way round.
// Pure data: no renderer, no fs, no config. ---

import type { ViewMode } from "../config/config-schema";
import type { PaneId } from "./layout";

// Re-exported from the layout tree module so the wiring layer can import
// `PaneId` from here (its historical home) without a second import path.
export type { PaneId } from "./layout";

// Move a pane's active tab to `dir` with a FRESH one-entry history — used when
// dual pane turns on: the hidden pane's boot-era history is stale, and opening
// at the current directory is the expectation (see normalizePanes wiring).
export const pointPaneAt = <T extends { history: string[]; histIdx: number; cwd: string }>(
  dst: T,
  dir: string,
): void => {
  dst.history = [dir];
  dst.histIdx = 0;
  dst.cwd = dir;
};

// Per-pane view mode: the pane's own stored mode wins, falling back to the
// global [ui] viewMode default. The tty console can't paint icon tiles (no
// graphics, no Nerd PUA), so it forces list/columns only — grid never renders
// there. `isTty` is a live predicate (read at call time) so a console flip
// applies without a rebuild of this helper.
export const viewModeFor = (state: { viewMode?: ViewMode }, defaultMode: ViewMode, isTty: () => boolean): ViewMode => {
  const mode = (state.viewMode ?? defaultMode) as ViewMode;
  // tty: list and columns are both text-cell layouts, so both survive the
  // console; grid needs rasters + PUA glyphs and is forced off
  if (isTty() && mode === "grid") return "list";
  return mode;
};

// --- Custom plugin views -------------------------------------------------
// A plugin view (api.views.register) is a fourth kind of pane view. It cannot
// live in `state.viewMode` (a core ViewMode), so the SELECTED plugin view id
// rides beside it in a WeakMap keyed by the pane's own state object: it
// follows the pane through the active-state facades (same object) and dies
// with the pane (stateMap drops it), with no field added to AppState.
const pluginViewByPane = new WeakMap<object, string>();

export const pluginViewIdOf = (state: object): string | null => pluginViewByPane.get(state) ?? null;

export const setPluginViewId = (state: object, id: string | null): void => {
  if (id === null) pluginViewByPane.delete(state);
  else pluginViewByPane.set(state, id);
};

// One slot of a pane's view cycle: a core ViewMode, or a plugin view id.
export type ViewSlot = ViewMode | { pluginView: string };

// The cycle order ctrl+g walks: core modes first, then every registered plugin
// view in load order. A plugin view is an unknown renderable, so — like grid —
// it stays off the tty console (no graphics/glyph guarantees there).
export const viewCycle = (isTty: () => boolean, pluginViews: readonly { id: string }[]): ViewSlot[] => {
  if (isTty()) return ["list", "columns"];
  return ["grid", "list", "columns", ...pluginViews.map((v) => ({ pluginView: v.id }))];
};

const viewSlotKey = (s: ViewSlot): string => (typeof s === "string" ? s : `plugin:${s.pluginView}`);

// The slot a pane is showing now: its plugin view when one is selected (a
// stale id — plugin since removed — falls back to the core mode at the caller),
// else the core view mode.
export const currentViewSlot = (
  state: { viewMode?: ViewMode },
  defaultMode: ViewMode,
  isTty: () => boolean,
): ViewSlot => {
  const id = pluginViewIdOf(state);
  return id === null ? viewModeFor(state, defaultMode, isTty) : { pluginView: id };
};

// The next slot in the cycle. An unknown current slot (stale plugin view id)
// restarts the cycle at its first entry, so ctrl+g always lands somewhere valid.
export const nextViewSlot = (cycle: readonly ViewSlot[], current: ViewSlot): ViewSlot => {
  const i = cycle.findIndex((s) => viewSlotKey(s) === viewSlotKey(current));
  const next = cycle[(i + 1) % cycle.length];
  return next ?? cycle[0] ?? "list";
};

// Typed Map.get that throws on a miss instead of returning `undefined`. The
// wiring layer indexes per-leaf maps (selections, toolbars, tabModels, …) and
// every miss is a programming error, so a throw beats a `!` assertion the linter
// forbids.
export const getMap = <K, V>(m: Map<K, V>, key: K): V => {
  if (!m.has(key)) throw new Error(`missing map entry ${String(key)}`);
  return m.get(key) as V;
};

export const makeLeafRegistry = <T>(
  panes: { leafIds(): PaneId[]; onTreeChange(cb: () => void): void },
  make: (id: PaneId) => T,
  dispose?: (value: T, id: PaneId) => void,
): Map<PaneId, T> => {
  const m = new Map<PaneId, T>();
  const sync = (): void => {
    const ids = panes.leafIds();
    for (const id of ids) if (!m.has(id)) m.set(id, make(id));
    for (const [id, v] of [...m]) {
      if (ids.includes(id)) continue;
      try {
        dispose?.(v, id);
      } catch {}
      m.delete(id);
    }
  };
  sync();
  panes.onTreeChange(sync);
  return m;
};

// Active-pane proxy facades moved to ./facades (re-exported for compat).
export { activeFacade, activeMapFacade, mergedMapFacade } from "./facades";
