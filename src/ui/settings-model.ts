// --- Settings model: the row data wiring settings rows to config/state.
// Row TYPES + pure semantics live in ./settings, the panel widget in
// ./ui-settings. Rows for schema-defined keys (config-schema.ts) are built
// generically here; hand-written rows are only the ones with special
// presentations: theme presets, tab-bar adaptive/on, show-hidden state sync.
// No renderer imports — ctx carries the sinks. ---
import { spawnSafe } from "../fs/spawn-safe";
import { checkAllPkgs } from "../app/deps";
import { spawnOpenTarget } from "../fs/open-url";
import { errMessage } from "../lib/uiutil";
import { THEME_PRESETS, type ThemePreset } from "../config/themes";
import type { LoadedPlugin } from "../plugins/plugin-api";
import {
  makeCommit,
  themeNearestIdx as settingsThemeNearestIdx,
  themePresetIdx as settingsThemePresetIdx,
  type SettingGroup,
  type SettingRow,
} from "./settings";
import { configPath, defaultConfig, type Config, type UiConfig } from "../config/config";
import {
  KEY_SCHEMA,
  UI_SCHEMA,
  keybindConflict,
  swapKeybind,
  type KeyAction,
  type UiSchemaRow,
  type ViewMode,
} from "../config/config-schema";
import { keySpecEqual, validateKeybindSpec } from "../config/keyspec";
import { isDark } from "./tty";
import { getPluginCommandBinds, setPluginCommandBinds } from "../plugins/plugin-api";
import {
  KEYMAP_PRESET_NAMES,
  PRESET_TYPE_TO_SEARCH,
  PRESET_VIEW_MODE,
  keymapPresetIdx,
  presetKeys,
} from "../config/keymap-presets";

export type SettingsModelCtx = {
  // live object refs — getters/setters read through them on every call
  config: Config;
  state: { showHidden: boolean };
  applyConfig(fresh: Config): void;
  scheduleSaveConfig(): void;
  // conflict toasts for remapping (wired to notify in the settings wiring)
  warn(message: string, title?: string): void;
  // installed plugins (loader aggregates them; absent = no plugins). The
  // model renders one category PER PLUGIN (never inside core groups), each
  // led by a core-built on/off toggle over the plugin's own store.
  plugins?: () => LoadedPlugin[];
  // fired after the on/off toggle writes the store: the wiring re-registers or
  // drops the plugin's UI slots and repaints (the store flag alone only feeds
  // the action-surface filters, which read it lazily). Optional for tests.
  onPluginEnabledChanged?(name: string, enabled: boolean): void;
  // system-theme resolve (terminal query → applyConfig): fired when the user
  // picks the System theme entry. Optional so row SHAPE stays testable
  // without it; absent = flag commits, derived colors land on next boot.
  resolveSystemTheme?(): void;
  // optional dependencies orchestration (wired in wiring/settings — spawn the
  // install or open a terminal / notify progress). Optional so row SHAPE stays
  // testable without it; rows no-op when absent. Never throws (fire-and-forget).
  depsInstall?: {
    install(targets: string[]): void;
    showCommand(targets: string[]): Promise<string>;
  };
  // console-mode read: when active the theme row is display-only (one static
  // console palette paints regardless of presets). Optional so tests stay light.
  isTtyMode?(): boolean;
  // built-ins + user themes from ~/.config/tfm/themes. Absent = bare
  // THEME_PRESETS (tests). The cycle row and nextTheme keybind read this so a
  // user theme lands in the list instead of being treated as "custom".
  themePresets?: ThemePreset[];
  // per-pane view mode: the ACTIVE pane's stored mode (not the global default),
  // so the settings view-mode cycle row shows what ctrl+g will flip next.
  // Absent = fall back to the global config value (older fakes).
  activeViewMode?: () => ViewMode;
  // git installer orchestration (wired in wiring/settings — prompt, danger
  // confirm, clone/pull/rm, rescan). Optional so row SHAPE stays testable
  // without it; rows no-op when absent. Never throws (fire-and-forget).
  pluginInstall?: {
    addFromUrl(): void;
    openFolder(): void;
    update(name: string): void;
    remove(name: string): void;
    // rescan + live panel rebuild (same path the install flow uses)
    reload(): void;
  };
};

export const makeSettingModel = (ctx: SettingsModelCtx) => {
  const presets = ctx.themePresets ?? THEME_PRESETS;
  const themePresetIdx = (): number => settingsThemePresetIdx(presets, ctx.config.theme);
  // plugin rows are boot-loaded once (restart-to-reload); absent without plugins
  const loadedPlugins = (): LoadedPlugin[] => ctx.plugins?.() ?? [];

  // fresh-object commit: applyConfig diffs vs its LAST-APPLIED state, but
  // building a fresh Config keeps renderer-flipping rows correct regardless
  // ONE boundary for [ui] prop access. UiSchemaRow props are already
  // `keyof UiConfig` (UiRow<K> in config-types), so schemaRow reads row.prop
  // directly — no string->key cast. Reads go through uiValue's single
  // generic cast; writes through setUi's generic patch.
  const uiValue = <T>(prop: keyof UiConfig): T => ctx.config.ui[prop] as T;
  const { commit, commitUi, commitKeys } = makeCommit(ctx);
  const setUi = <K extends keyof UiConfig>(prop: K, value: UiConfig[K]): void => commitUi({ [prop]: value });

  // cache invalidation: config/plugin changes bump this; the rows are read
  // through live closures, so only the ROW SET is cached (see settingGroups)
  let groupsCache: { sig: string; groups: SettingGroup[] } | null = null;
  let pluginCache: { plugins: LoadedPlugin[]; enabled: boolean[]; groups: SettingGroup[] } | null = null;
  let depsSnapshot: ReturnType<typeof checkAllPkgs> | null = null;
  const invalidate = (): void => {
    groupsCache = null;
    pluginCache = null;
    depsSnapshot = null;
  };

  const resetToDefaults = (): void => {
    const fresh = structuredClone(defaultConfig);
    ctx.state.showHidden = fresh.ui.showHidden;
    commit(fresh);
  };

  // generic row builders — one per schema kind
  const schemaRow = (row: UiSchemaRow): SettingRow => {
    const prop = row.prop;
    switch (row.kind) {
      case "int":
        return {
          kind: "stepper",
          label: row.label,
          blurb: row.blurb,
          ...(row.restart ? { restart: true as const } : {}),
          min: row.min,
          max: row.max,
          step: row.step,
          // the schema row's unit belongs in the VALUE column ("26 cells",
          // "40%", "2 s"), singularized at 1 only for word units ("1 cell") —
          // a plural unit on a 1-cell row reads as a typo, while "%"/"ms"/"s"
          // have no singular (the old /s$/ strip printed "1 m"). The blurb
          // stays plain-language and unit-free by design.
          fmt: (v) => {
            if (!row.unit) return `${v}`;
            if (row.unit === "%") return `${v}%`;
            if (v === 1 && (row.unit === "cells" || row.unit === "rows" || row.unit === "files")) {
              return `${v} ${row.unit.replace(/s$/, "")}`;
            }
            return `${v} ${row.unit}`;
          },
          get: () => uiValue<number | undefined>(prop) ?? row.def,
          set: (v) => setUi(prop, v),
        };
      case "bool":
        return {
          kind: "toggle",
          label: row.label,
          blurb: row.blurb,
          ...(row.restart ? { restart: true as const } : {}),
          get: () => !!uiValue<boolean | undefined>(prop),
          set: (v) => setUi(prop, v),
        };
      case "enum":
        return {
          kind: "cycle",
          label: row.label,
          blurb: row.blurb,
          ...(row.restart ? { restart: true as const } : {}),
          names: [...row.values],
          // per-pane view mode: the ACTIVE pane's stored mode wins over the
          // global default, so the cycle row shows what ctrl+g will flip next
          getIdx: () =>
            row.prop === "viewMode" && ctx.activeViewMode
              ? row.values.indexOf(ctx.activeViewMode())
              : row.values.indexOf(String(uiValue<string | undefined>(prop) ?? row.def)),
          setIdx: (i) => setUi(prop, row.values[i] ?? row.def),
        };
      // [ui] toolbar is a list of item ids, parse-only for now: its editing
      // surface ships with the toolbar UI stage and the row is skipped from
      // the generic builder via SPECIAL_UI_PROPS, so this branch exists only
      // to keep the switch exhaustive.
      // shortcut: no toolbar-item editor in the GUI yet; edit [ui] toolbar by
      // hand or via config.example.toml until the toolbar UI stage lands.
      case "strarray":
        return { kind: "header", label: row.label };
    }
  };

  const keybindRow = (action: KeyAction, label: string, blurb: string): SettingRow => ({
    kind: "keybind",
    label,
    blurb,
    get: () => ctx.config.keys[action] ?? [],
    set: (v) => {
      // core clash: no commit, no warn — the outcome lets the capture flow
      // offer an inline Enter-to-swap instead of a dead-end toast
      for (const spec of v) {
        const clash = keybindConflict(ctx.config, action, spec);
        if (clash) {
          const labelOf = KEY_SCHEMA.find((r) => r.action === clash)?.label ?? clash;
          return { status: "conflict", spec, owner: clash, ownerLabel: labelOf };
        }
        const pluginOwner = pluginBindOwner(spec);
        if (pluginOwner) {
          ctx.warn(`"${spec}" is already used by: ${pluginOwner}`, "keybind conflict");
          return { status: "rejected", spec };
        }
      }
      commitKeys(action, v);
      return { status: "applied" };
    },
    swap: (spec) => {
      // Enter on the swap offer: steal the spec from its current owner in ONE
      // commit (the owner keeps its other binds). A meanwhile-moved owner
      // (preset applied under the open panel) degrades to a plain set.
      const clash = keybindConflict(ctx.config, action, spec);
      if (!clash) {
        commitKeys(action, [spec]);
        return;
      }
      const next = swapKeybind(ctx.config.keys, clash, action, spec);
      commit({ ui: { ...ctx.config.ui }, theme: { ...ctx.config.theme }, keys: next });
    },
  });

  const uiRowsIn = (group: NonNullable<UiSchemaRow["group"]>): UiSchemaRow[] =>
    UI_SCHEMA.filter((r): r is UiSchemaRow => r.section === "ui" && r.group === group);

  // rows whose presentation a generic schema row can't express (theme presets
  // (+ the System terminal-following entry), adaptive/on tab bar, live
  // show-hidden state sync) are hand-built and substituted IN PLACE of the
  // schema row. 'toolbar' has no GUI editor yet (skipped). Keyed by prop so a
  // label rename can't silently drop a row; exported so a test can assert
  // every key exists in UI_SCHEMA (fails loudly on a prop rename).
  type SpecialUiRow = { row: () => SettingRow; place: "inline" | "afterFirstHeader" } | null;
  // (prop set exported at module scope)

  const specialForRow = (prop: string): SpecialUiRow | undefined => {
    switch (prop) {
      case "tabBar":
        return { row: tabBarRow, place: "inline" };
      case "showHidden":
        return { row: hiddenFilesRow, place: "afterFirstHeader" };
      case "followTerminal":
        return { row: themeRow, place: "afterFirstHeader" };
      case "toolbar":
        return null;
      default:
        return undefined;
    }
  };

  const themeRow = (): SettingRow => {
    // "System" leads: it owns the [ui] follow-terminal knob (the schema row
    // is skipped in genericUiRows via SPECIAL_UI_PROPS) and builds the theme
    // from the terminal's own colors on select; presets sit behind it at +1.
    // On the console the row is display-only: one static palette paints no
    // matter the preset, so adjusting warns instead of committing (config is
    // still stored, and applies back on a graphical terminal).
    const names = ["System", ...presets.map((p) => p.name)];
    return {
      kind: "cycle",
      label: "theme",
      blurb: "Pick a look, or follow your terminal",
      repaint: true,
      names,
      getIdx: () => {
        if (ctx.isTtyMode?.()) return -1;
        if (ctx.config.ui.followTerminal) return 0;
        const i = themePresetIdx();
        return i < 0 ? -1 : i + 1;
      },
      setIdx: (i) => {
        if (ctx.isTtyMode?.()) {
          ctx.warn("theme is fixed on the console — presets apply back on a graphical terminal", "theme");
          return;
        }
        if (i === 0) {
          commit({
            ui: { ...ctx.config.ui, followTerminal: true },
            theme: { ...ctx.config.theme },
            keys: { ...ctx.config.keys },
          });
          // fire-and-forget by contract: the wiring wraps the promise with
          // .catch (a try/catch here could never see an async rejection)
          ctx.resolveSystemTheme?.();
          return;
        }
        // i - 1 indexes the preset list; a stale index leaves the theme alone
        const preset = presets[i - 1];
        if (!preset) return;
        commit({
          ui: { ...ctx.config.ui, followTerminal: false },
          theme: { ...preset.theme },
          keys: { ...ctx.config.keys },
        });
      },
      // hand-edited themes match no preset: name the nearest one with a ~
      // prefix (picking any preset returns to an exact match). On the console
      // the static palette is named instead.
      customLabel: () => {
        if (ctx.isTtyMode?.()) return isDark(ctx.config.theme.bg) ? "Console" : "Console Light";
        const n = settingsThemeNearestIdx(presets, ctx.config.theme);
        const near = n >= 0 ? presets[n] : undefined;
        return near ? `~${near.name}` : "custom";
      },
    };
  };

  const hiddenFilesRow = (): SettingRow => ({
    kind: "toggle",
    label: "hidden files",
    blurb: "Show hidden files",
    // state.showHidden is the effective runtime flag (the remap bind writes
    // it without persisting); config is only updated when the GUI commits
    get: () => ctx.state.showHidden,
    set: (v) => {
      ctx.state.showHidden = v;
      commitUi({ showHidden: v });
    },
  });

  // cycle, not toggle: false = adaptive (strip only with 2+ tabs), true = always
  const tabBarRow = (): SettingRow => ({
    kind: "cycle",
    label: "tab bar",
    blurb: "Always show the tab strip",
    names: ["adaptive", "on"],
    getIdx: () => (ctx.config.ui.tabBar ? 1 : 0),
    setIdx: (i) => commitUi({ tabBar: i === 1 }),
  });

  // keymap preset switch (tfm/yazi): one batch commit over the whole [keys]
  // table + the type-to-search/view flips, like manual remaps (nothing
  // stashed). Leads the keys category outright (theme, appearance's other
  // hand row, rides that category's look header instead).
  const keymapPresetRow = (): SettingRow => ({
    kind: "cycle",
    label: "keymap preset",
    blurb: "tfm or yazi style shortcuts",
    // repaint: one batch rewrites EVERY keybind row's value, so the panel
    // must rebuild (afterAdjust only repaints the adjusted row itself —
    // without this the new binds appear only as rows scroll into view)
    repaint: true,
    names: [...KEYMAP_PRESET_NAMES],
    getIdx: () => keymapPresetIdx(ctx.config.keys),
    setIdx: (i) => {
      const name = KEYMAP_PRESET_NAMES[i];
      if (name === undefined) return;
      commit({
        ui: { ...ctx.config.ui, typeToSearch: PRESET_TYPE_TO_SEARCH[name], viewMode: PRESET_VIEW_MODE[name] },
        theme: { ...ctx.config.theme },
        keys: presetKeys(name),
      });
      ctx.warn(
        name === "yazi"
          ? "yazi keymap on · list view, hjkl move, space toggles, q quits, / searches"
          : "tfm keymap on · grid view, type-to-search restored",
        "keymap preset",
      );
    },
    customLabel: () => "custom",
  });

  // keys category: same subsection-divider mechanism as genericUiRows —
  // one header row where the schema subsection changes (first section leads
  // with one too, so every binds group is labeled)
  const keyRowsWithHeaders = (): SettingRow[] => {
    const rows: SettingRow[] = [keymapPresetRow()];
    let subsection = "";
    for (const r of KEY_SCHEMA) {
      if (r.subsection && r.subsection !== subsection) {
        subsection = r.subsection;
        rows.push({ kind: "header", label: r.subsection });
      }
      rows.push(keybindRow(r.action, r.label, r.blurb));
    }
    return rows;
  };

  // master toggles that gate dependent rows (schema showWhen): flipping one
  // must rebuild the panel so children appear/vanish live (afterAdjust only
  // repaints the adjusted row's own value text without this)
  const GATING_MASTERS = new Set([
    "fileAnimation",
    "fileHoverAnimation",
    "sidebarAnimation",
    "sidebarHoverAnimation",
    "topbarAnimation",
    "directoryBarAnimation",
    "previewEnabled",
    "infoSidebar",
    "sidebarAutoHide",
    "previewAutoHide",
    "terminalAutoHide",
    "listingsCache",
    "windowedGrid",
  ]);

  const genericUiRows = (group: NonNullable<UiSchemaRow["group"]>): SettingRow[] => {
    const rows: SettingRow[] = [];
    // subsection dividers: one header row where the schema's subsection name
    // changes — including the first section, so every group with dividers is
    // uniformly labeled (groups without subsections render no headers at all).
    // showWhen filters BEFORE header emission, so a fully hidden section
    // leaves no orphan header behind.
    let subsection = "";
    const live = uiRowsIn(group).filter((row) => row.showWhen?.(ctx.config.ui) ?? true);
    // hand-built rows whose place is "afterFirstHeader" are deferred so they
    // land under the group's first subsection header (theme under look,
    // hidden files under listing) without a hard-coded label lookup.
    const deferred: SettingRow[] = [];
    for (const row of live) {
      const special = specialForRow(row.prop);
      if (special === null) continue; // no GUI editor (toolbar)
      if (special) {
        if (special.place === "inline") {
          if (row.subsection && row.subsection !== subsection) {
            subsection = row.subsection;
            rows.push({ kind: "header", label: row.subsection });
          }
          rows.push(special.row());
        } else {
          deferred.push(special.row());
        }
        continue;
      }
      if (row.subsection && row.subsection !== subsection) {
        subsection = row.subsection;
        rows.push({ kind: "header", label: row.subsection });
      }
      const built = schemaRow(row);
      // these change the PANEL's own colors (or its icons) — their adjust must re-render it
      if (
        row.prop === "uiStyle" ||
        row.prop === "transparentBg" ||
        row.prop === "icons" ||
        row.prop === "ttyMode" ||
        row.prop === "forceGlyph" ||
        GATING_MASTERS.has(row.prop)
      ) {
        if (built.kind === "toggle" || built.kind === "cycle") built.repaint = true;
      }
      rows.push(built);
    }
    if (deferred.length) {
      const at = rows.findIndex((r) => r.kind === "header");
      if (at >= 0) rows.splice(at + 1, 0, ...deferred);
      else rows.unshift(...deferred);
    }
    return rows;
  };

  // ordered categories: schema `group` id -> GUI label + category icon. Icons
  // are existing assets/icons SVGs; a wrong name silently falls back to the
  // generic cog (AGENTS.md), so keep these byte-identical to filenames.
  // Order is everyday priority: look first, tuning last. layout (one
  // surface-ordered category: view/sidebar/preview/terminal/panes/grid/list)
  // and animations sit directly under appearance: they answer "how does the
  // UI look and move?".
  const CATEGORIES: { id: NonNullable<UiSchemaRow["group"]>; label: string; icon: string }[] = [
    { id: "appearance", label: "appearance", icon: "palette" },
    { id: "layout", label: "layout", icon: "select-all" },
    { id: "animations", label: "animations", icon: "play" },
    { id: "files", label: "files & session", icon: "folder" },
    { id: "behavior", label: "behavior", icon: "clock" },
    { id: "keys", label: "keys", icon: "keyboard" },
    { id: "optimization", label: "optimization", icon: "lightning-bolt" },
    { id: "advanced", label: "advanced", icon: "cog" },
  ];

  const advancedRows = (): SettingRow[] => [
    ...genericUiRows("advanced"),
    {
      kind: "action",
      label: "reset to defaults",
      blurb: "Put every setting back",
      keepOpen: true,
      run: resetToDefaults,
    },
    {
      kind: "action",
      label: "edit config.toml…",
      blurb: "Open the settings file",
      run: () => {
        spawnOpenTarget(spawnSafe, configPath(), (err) => ctx.warn(err.message, "config"));
      },
    },
    ...systemToolsRows(),
  ];

  const systemToolsRows = (): SettingRow[] => {
    // read statuses once per process/config epoch (Bun.which per tool) — the
    // panel invalidates on openMenu so installs are picked up on reopen
    if (!depsSnapshot) depsSnapshot = checkAllPkgs();
    const { statuses } = depsSnapshot;
    const rows: SettingRow[] = [
      {
        kind: "header",
        label: "system tools",
      },
    ];
    for (const st of statuses) {
      const label = st.installed ? `${st.spec.name} · installed` : `${st.spec.name} · missing`;
      const blurb = st.installed ? `${st.spec.blurb}` : `${st.spec.blurb} — not installed`;
      rows.push({
        kind: "action",
        label,
        blurb,
        keepOpen: true,
        run: () => {
          if (st.installed) return;
          if (ctx.depsInstall) {
            ctx.depsInstall.install([st.spec.id]);
          } else {
            ctx.warn(`Install manually: ${st.spec.name}`, "system tools");
          }
        },
      });
    }
    rows.push({
      kind: "action",
      label: "install all missing…",
      blurb: "Install every uninstalled optional tool",
      keepOpen: true,
      run: () => {
        const missing = statuses.filter((s) => !s.installed).map((s) => s.spec.id);
        if (missing.length === 0) {
          ctx.warn("All optional tools are already installed", "system tools");
          return;
        }
        if (ctx.depsInstall) {
          ctx.depsInstall.install(missing);
        } else {
          ctx.warn(`Install manually: ${missing.join(", ")}`, "system tools");
        }
      },
    });
    rows.push({
      kind: "action",
      label: "show install command…",
      blurb: "Print the install command without running it",
      keepOpen: true,
      run: () => {
        const missing = statuses.filter((s) => !s.installed).map((s) => s.spec.id);
        if (ctx.depsInstall) {
          ctx.depsInstall
            .showCommand(missing)
            .then((cmd) => ctx.warn(cmd, "install command"))
            .catch((err) => ctx.warn(errMessage(err), "install command"));
        } else {
          ctx.warn("No package manager detected", "system tools");
        }
      },
    });
    return rows;
  };

  const settingGroups = (): SettingGroup[] => {
    // memoize the row SET per config/plugin epoch: the rows are closures over
    // live config, so only the composition (which rows, in which order) is
    // cached. Signature covers every ui value a showWhen can read, so a
    // gating toggle's children appear/vanish live (the repaint path calls
    // invalidate() via commit).
    const sig = `${JSON.stringify(ctx.config.ui)}|${ctx.isTtyMode?.() ? "1" : "0"}`;
    if (groupsCache && groupsCache.sig === sig) return groupsCache.groups;
    const groups = CATEGORIES.map((cat) => {
      let rows: SettingRow[];
      switch (cat.id) {
        case "keys":
          rows = keyRowsWithHeaders();
          break;
        case "advanced":
          rows = advancedRows();
          break;
        default:
          rows = genericUiRows(cat.id);
      }
      return { header: cat.label, icon: cat.icon, rows };
    });
    groupsCache = { sig, groups };
    return groups;
  };

  // one category per installed plugin, each led by its on/off toggle. The
  // toggle is `repaint` so flipping it rebuilds the panel live (rows vanish
  // or appear without a restart); the toggle itself always stays so a
  // disabled plugin can be re-enabled. Reads the store on every build, so
  // the rows always reflect the persisted flag. A throwing store/row never
  // breaks the other plugins' categories — that plugin degrades to its
  // toggle alone (or enabled=true when even the flag read fails).
  const safeEnabled = (p: LoadedPlugin): boolean => {
    try {
      return p.store.get("enabled", true);
    } catch (err) {
      try {
        ctx.warn(`plugin ${p.name} store failed: ${errMessage(err)}`, "plugins");
      } catch {}
      return true;
    }
  };

  // guarded-warn: run + warn through ctx.warn; the warn itself is try/catch'd
  // (a failing sink must never break the row). Shared by the 5 plugin rows.
  const guardedRun = (msg: string, run: () => void): void => {
    try {
      run();
    } catch (err) {
      try {
        ctx.warn(`${msg}: ${errMessage(err)}`, "plugins");
      } catch {}
    }
  };
  // owner lookup across plugin commands (core coverage lives in
  // keybindConflict, which only knows KeyAction).
  const pluginBindOwner = (spec: string, except?: { plugin: LoadedPlugin; id: string }): string | null => {
    for (const q of loadedPlugins()) {
      for (const qc of q.commands) {
        if (except && q === except.plugin && qc.id === except.id) continue;
        for (const owned of getPluginCommandBinds(q, qc.id)) {
          if (keySpecEqual(owned, spec)) return qc.title;
        }
      }
    }
    return null;
  };

  // installer category — ALWAYS first so the Plugins view exists (and the
  // install flow is discoverable) before anything is installed. Rows dispatch
  // to the wiring-provided orchestration; they no-op when it is absent.
  const installGroup = (): SettingGroup => ({
    header: "add plugins",
    rows: [
      {
        kind: "action",
        label: "add from git URL…",
        blurb: "Install a plugin from a link",
        keepOpen: true,
        run: () => {
          guardedRun("add plugin failed", () => ctx.pluginInstall?.addFromUrl());
        },
      },
      {
        kind: "action",
        label: "open plugins folder…",
        blurb: "Browse installed plugins",
        // not keepOpen: navigating with the menu up strands the user over a
        // changed cwd — close first (rowActivate closes, then runs), landing
        // in the folder
        run: () => {
          guardedRun("open plugins folder failed", () => ctx.pluginInstall?.openFolder());
        },
      },
      {
        kind: "action",
        label: "reload plugins…",
        blurb: "Rescan and rebuild the panel",
        // keepOpen: the rescan repopulates the panel in place; closing first
        // would wipe the user's position in the install group
        keepOpen: true,
        run: () => {
          guardedRun("reload plugins failed", () => ctx.pluginInstall?.reload());
        },
      },
    ],
  });

  // per-plugin lifecycle rows (git update + remove with danger confirm —
  // the orchestration rescans + rebuilds the panel afterwards)
  const lifecycleRows = (p: LoadedPlugin): SettingRow[] => [
    {
      kind: "action",
      label: "update from git",
      blurb: "Pull the newest version",
      keepOpen: true,
      run: () => {
        guardedRun(`update ${p.name} failed`, () => ctx.pluginInstall?.update(p.name));
      },
    },
    {
      kind: "action",
      label: "remove…",
      blurb: "Delete this plugin",
      keepOpen: true,
      run: () => {
        guardedRun(`remove ${p.name} failed`, () => ctx.pluginInstall?.remove(p.name));
      },
    },
  ];

  const pluginGroups = (): SettingGroup[] => {
    const __plugins = loadedPlugins();
    const __enabled = __plugins.map(safeEnabled);
    const pc = pluginCache;
    if (
      pc &&
      pc.plugins.length === __plugins.length &&
      __plugins.every((p, i) => pc.plugins[i] === p) &&
      __enabled.every((v, i) => pc.enabled[i] === v)
    )
      return pc.groups;
    const __groups = [
      installGroup(),
      ...__plugins.map((p) => {
        const enabledRow: SettingRow = {
          kind: "toggle",
          label: "enabled",
          repaint: true,
          get: () => safeEnabled(p),
          set: (v) => {
            guardedRun(`plugin ${p.name} store failed`, () => {
              p.store.set("enabled", v);
              ctx.onPluginEnabledChanged?.(p.name, v);
            });
          },
        };
        let rows: SettingRow[];
        try {
          rows = safeEnabled(p) ? p.rows : [];
        } catch {
          rows = [];
        }
        // one remappable keybind row per plugin command (persisted in the
        // plugin's own store under keys:<id>, never in config.toml).
        let keyRows: SettingRow[] = [];
        try {
          if (safeEnabled(p) && p.commands.length) {
            keyRows = p.commands.map(
              (c): SettingRow => ({
                kind: "keybind",
                label: `${c.title} (key)`,
                get: () => getPluginCommandBinds(p, c.id),
                set: (v): undefined => {
                  // every rejection warns through the guarded helper (a
                  // throwing warn must never escape a row setter)
                  const reject = (message: string): void => {
                    try {
                      ctx.warn(message, "keybind conflict");
                    } catch {}
                  };
                  for (const spec of v) {
                    const problem = validateKeybindSpec(spec);
                    if (problem) {
                      reject(`"${spec}" invalid: ${problem}`);
                      return;
                    }
                    // core owns its binds — plugins remap around them
                    for (const row of KEY_SCHEMA) {
                      for (const owned of ctx.config.keys[row.action] ?? []) {
                        if (keySpecEqual(owned, spec)) {
                          reject(`"${spec}" is already used by: ${row.label}`);
                          return;
                        }
                      }
                    }
                    // other plugins (and sibling commands) own theirs too
                    const siblingOwner = pluginBindOwner(spec, { plugin: p, id: c.id });
                    if (siblingOwner) {
                      reject(`"${spec}" is already used by: ${siblingOwner}`);
                      return;
                    }
                  }
                  guardedRun(`plugin ${p.name} store failed`, () => setPluginCommandBinds(p, c.id, v));
                },
              }),
            );
          }
        } catch {
          keyRows = [];
        }
        // manifest metadata in the category header: name · version · author · description
        const meta = [p.version, p.author, p.description.slice(0, 40)].filter(Boolean).join(" · ");
        return {
          header: meta ? `${p.name} · ${meta}` : p.name,
          rows: [enabledRow, ...rows, ...keyRows, ...lifecycleRows(p)],
        };
      }),
    ];
    pluginCache = { plugins: __plugins, enabled: __enabled, groups: __groups };
    return __groups;
  };

  return {
    settingGroups,
    pluginGroups,
    resetToDefaults,
    invalidate,
    enabledPluginCount: () => loadedPlugins().filter(safeEnabled).length,
    hasPlugins: () => loadedPlugins().length > 0,
  };
};

// static prop sets for tests (values are always the same regardless of ctx)
export const SPECIAL_UI_PROPS = new Set(["showHidden", "tabBar", "followTerminal", "toolbar"]);
export const GATING_MASTERS = new Set([
  "fileAnimation",
  "fileHoverAnimation",
  "sidebarAnimation",
  "sidebarHoverAnimation",
  "topbarAnimation",
  "directoryBarAnimation",
  "previewEnabled",
  "infoSidebar",
  "sidebarAutoHide",
  "previewAutoHide",
  "terminalAutoHide",
  "listingsCache",
  "windowedGrid",
]);
