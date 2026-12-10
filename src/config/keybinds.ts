// --- The keybind-conflict domain: which action owns a spec, the whole-table
// scan behind the boot/reload toast, the steal-the-bind swap, and the one-line
// summary. Pure over an explicit [keys] row list, so this module does not
// import the row tables (they live in ./config-schema, which re-exports these
// functions under their public names). The key-spec vocabulary itself is
// ./keyspec. ---
import { canonicalKeySpec, keySpecEqual, parseKeySpec } from "./keyspec";
import type { KeyAction } from "./config-types";

// one [keys] row as far as conflicts care: the action and its settings label
export type KeybindRow = { action: KeyAction; label: string };

// every spec owned by more than one action (the whole-table scan behind the
// boot/live-reload conflict toast — keybindConflict below is the single-spec
// check behind the settings capture flow)
export type KeybindConflict = { spec: string; actions: KeyAction[] };

// first OTHER action that already owns this spec, for conflict checks
export const keybindConflictIn = (
  rows: readonly KeybindRow[],
  keys: Record<KeyAction, string[]>,
  action: KeyAction,
  specStr: string,
): KeyAction | null => {
  if (!parseKeySpec(specStr)) return null;
  for (const row of rows) {
    if (row.action === action) continue;
    for (const s of keys[row.action] ?? []) {
      if (keySpecEqual(s, specStr)) return row.action;
    }
  }
  return null;
};

export const findKeybindConflictsIn = (
  rows: readonly KeybindRow[],
  keys: Record<KeyAction, string[]>,
): KeybindConflict[] => {
  // O(1) lookup by canonical spec string: the old groups.find() linear-scanned
  // a growing array per spec (~60 actions = ~1800 comparisons, negligible
  // today, but the pattern degrades linearly per added keybind — plugins
  // multiply specs). canonicalKeySpec (keyspec.ts) folds enter==return and
  // normalizes modifier order, so two equivalent specs share one group.
  const groups = new Map<string, KeybindConflict>();
  for (const row of rows) {
    for (const s of keys[row.action] ?? []) {
      const k = canonicalKeySpec(s);
      if (!k) continue;
      const existing = groups.get(k);
      if (existing) {
        if (!existing.actions.includes(row.action)) existing.actions.push(row.action);
      } else groups.set(k, { spec: s, actions: [row.action] });
    }
  }
  return [...groups.values()].filter((g) => g.actions.length > 1);
};

// steal one spec: the owner loses exactly that bind (possibly unbinding it —
// an explicit [] is a legal unbind) and the target takes it alone, matching
// the capture flow's single-bind replace
export const swapKeybind = (
  keys: Record<KeyAction, string[]>,
  from: KeyAction,
  to: KeyAction,
  spec: string,
): Record<KeyAction, string[]> => ({
  ...keys,
  [from]: (keys[from] ?? []).filter((s) => !keySpecEqual(s, spec)),
  [to]: [spec],
});

// one human line per clash for toasts/logs (empty when clean)
export const describeConflicts = (conflicts: readonly KeybindConflict[], rows: readonly KeybindRow[]): string =>
  conflicts
    .map((c) => `"${c.spec}" on ${c.actions.map((a) => rows.find((r) => r.action === a)?.label ?? a).join(" + ")}`)
    .join("; ");
