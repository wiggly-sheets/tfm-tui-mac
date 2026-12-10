// --- The settings-panel row vocabulary: what a settings GUI row can be, and
// the structural check that keeps a malformed plugin row from reaching the
// panel. A leaf that imports nothing at runtime (the KeyAction reference is
// type-only), so the plugin api can name a row without pulling the key tables
// in ./config-schema. ui/settings re-exports these, keeping the layering
// acyclic. ---
import type { KeyAction } from "./config-types";

// `repaint` rows (theme / ui-style / transparent-bg) change the panel's own
// colors — their adjust re-renders the panel; other value rows update their
// value text by id (targeted, no rebuild — see the OOM note in AGENTS.md)
export type SettingRow =
  | {
      kind: "toggle";
      label: string;
      blurb?: string;
      repaint?: boolean;
      restart?: boolean;
      get: () => boolean;
      set: (v: boolean) => void;
    }
  | {
      kind: "stepper";
      label: string;
      blurb?: string;
      repaint?: boolean;
      restart?: boolean;
      min: number;
      max: number;
      step: number;
      fmt: (v: number) => string;
      get: () => number;
      set: (v: number) => void;
    }
  | {
      kind: "cycle";
      label: string;
      blurb?: string;
      repaint?: boolean;
      restart?: boolean;
      names: string[];
      getIdx: () => number;
      setIdx: (i: number) => void;
      // shown when getIdx() is -1 (value matches no preset). Only the theme
      // row goes custom today — a bare "custom" never says custom *what*,
      // so the theme row reports "~<nearest preset>" instead.
      customLabel?: () => string;
    }
  // key rows are enter/click-driven (capture flow in ui-settings), not adjustable.
  // set reports an outcome: the panel offers Enter-to-swap on conflict and
  // stays in capture on rejection (both already warned or self-explanatory),
  // so only "applied" ends the capture. swap steals one spec from its owner
  // (core rows only — plugin binds live in their own store, no cross-store
  // steals) and is undefined on rows that never conflict (plugin rows).
  | {
      kind: "keybind";
      label: string;
      blurb?: string;
      get: () => string[];
      set: (v: string[]) => undefined | KeybindSetResult;
      swap?: (spec: string) => void;
    }
  | { kind: "action"; label: string; blurb?: string; keepOpen?: boolean; run: () => void }
  // divider rows split a long category into labeled sections (animations/panes).
  // Non-interactive: never take the cursor, never adjust/activate — the settings
  // shell + panel skip them the way the file menu skips separators.
  | { kind: "header"; label: string };

export type SettingGroup = { header?: string; icon?: string; rows: SettingRow[] };

// outcome of a keybind capture commit (see the keybind row above)
export type KeybindSetResult =
  | { status: "applied" }
  | { status: "conflict"; spec: string; owner: KeyAction; ownerLabel: string }
  | { status: "rejected"; spec: string };

// structural validation for plugin settings rows (mirrors per-entry preview/
// commands validation): a malformed row like {kind:"toggle"} with no get/set
// would otherwise crash the settings panel at render or throw out of the
// keypress handler on adjust — invalid entries drop, the plugin stays.
export const isValidSettingRow = (r: unknown): boolean => {
  if (typeof r !== "object" || r === null) return false;
  const row = r as Record<string, unknown>;
  if (typeof row.label !== "string") return false;
  switch (row.kind) {
    case "toggle":
      return typeof row.get === "function" && typeof row.set === "function";
    case "stepper":
      return (
        typeof row.min === "number" &&
        typeof row.max === "number" &&
        typeof row.step === "number" &&
        typeof row.fmt === "function" &&
        typeof row.get === "function" &&
        typeof row.set === "function"
      );
    case "cycle":
      return (
        Array.isArray(row.names) &&
        row.names.every((s) => typeof s === "string") &&
        typeof row.getIdx === "function" &&
        typeof row.setIdx === "function"
      );
    case "keybind":
      return typeof row.get === "function" && typeof row.set === "function";
    case "action":
      return typeof row.run === "function";
    case "header":
      return true; // label already checked above; no handlers to validate
    default:
      return false;
  }
};
