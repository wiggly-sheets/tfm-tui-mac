// --- The TOML writer: hand-built (all values are scalars) so each key's doc
// comment is regenerated from its row — smol-toml can't round-trip comments,
// but the rows know them. Pure over an explicit row set, so this module does
// not import the row tables (they live in ./config-schema, which re-exports
// these functions under their public names). ---
import type { Config, SchemaRow } from "./config-types";

// the four sections in file order; each is that section's rows
export type SchemaRows = {
  ui: readonly SchemaRow[];
  theme: readonly SchemaRow[];
  keys: readonly SchemaRow[];
  update: readonly SchemaRow[];
};

const tomlString = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

const tomlValue = (v: string | number | boolean | string[]): string => {
  if (Array.isArray(v)) return `[${v.map(tomlString).join(", ")}]`;
  if (typeof v === "string") return tomlString(v);
  return String(v);
};

// the row's section decides which config sub-object holds the value, and the
// row's `prop` is typed to that sub-object's keys, so every branch indexes it
// without a cast.
const valueFor = (cfg: Config, row: SchemaRow): string | number | boolean | string[] => {
  switch (row.section) {
    case "theme":
      return cfg.theme[row.prop];
    case "keys":
      return cfg.keys[row.prop] ?? row.def;
    case "update":
      return cfg.update[row.prop];
    default:
      return cfg.ui[row.prop];
  }
};

// Column-aligned within each section.
export const serializeBody = (rows: SchemaRows, cfg: Config): string => {
  const sections: Array<{ name: string; rows: readonly SchemaRow[] }> = [
    { name: "ui", rows: rows.ui },
    { name: "theme", rows: rows.theme },
    { name: "keys", rows: rows.keys },
    { name: "update", rows: rows.update },
  ];
  let out = "";
  for (const sec of sections) {
    out += `\n[${sec.name}]\n`;
    const keyW = Math.max(...sec.rows.map((r) => r.tomlKey.length));
    const valW = Math.max(...sec.rows.map((r) => tomlValue(valueFor(cfg, r)).length));
    for (const row of sec.rows) {
      const val = tomlValue(valueFor(cfg, row));
      const doc = row.restart ? `${row.doc} (needs restart)` : row.doc;
      out += `${row.tomlKey.padEnd(keyW)} = ${val.padEnd(valW)}  # ${doc}\n`;
    }
  }
  return out;
};

export const serializeConfig = (rows: SchemaRows, cfg: Config): string => {
  return (
    "# tfm configuration\n" +
    "# Also editable live: press esc -> Settings in the app.\n" +
    "# Per-key comments below are regenerated from the app's schema on save.\n" +
    serializeBody(rows, cfg)
  );
};

export const exampleToml = (rows: SchemaRows, cfg: Config): string => {
  return (
    "# tfm configuration\n" +
    "# Location: ~/.config/tfm/config.toml (or $XDG_CONFIG_HOME/tfm/config.toml)\n" +
    "# Override path with $TFM_CONFIG. Missing file = all defaults.\n" +
    "# Invalid values are ignored per-key (falls back to default), never fatal.\n" +
    "# [keys]: every action can carry several binds. Bare letters/numbers are\n" +
    "# loadable here and in presets (bound bare keys navigate before the\n" +
    "# type-to-search catch-all); [ui] type-to-search=off stops unbound ones\n" +
    "# from filtering. The settings capture UI still reserves them.\n" +
    serializeBody(rows, cfg)
  );
};
