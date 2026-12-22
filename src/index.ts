// --- tfm — composition root. All logic lives in the ./modules it wires; this
// file (plus ./wiring/*) only instantiates them, in one load-bearing order.
// Cross-cluster references that point backwards in that order are TDZ arrows
// (the wiring modules receive them as getters) — the same seam rule the
// widget factories use internally. Order:
//   core → nav → chrome (renderer boots here) → grid foundation → fileops →
//   plugins → grid → settings → watcher → hover drawer → boot → retheme →
//   dnd → resize → keymap ---
//
// The app graph loads LAZILY (dynamic imports below): --version must answer
// in milliseconds, not after OpenTUI natives + the whole graph load (~250ms).

import pkg from "../package.json";
import path from "node:path";
import { lstatSync, statSync, type Stats } from "node:fs";
import { parseArgs, usageText } from "./app/cli";
// type-only: erased at load, so it does not pull the graph into --version
import type { MouseResizeWiring } from "./wiring/mouse-resize";
import type { UpdateWiring } from "./wiring/update";
// gridDrag is a pure shared-state singleton (no renderer imports); static
// import is side-effect-free and does not pull the app graph into --version
import { gridDrag } from "./input/grid-input";
// toolbarDrag is the same kind of pure shared-state singleton (stage B3)
import { toolbarDrag } from "./input/toolbar-drag";

// --- CLI: one parse for the whole process. --help/--version and parse errors
// answer BEFORE the lazy app graph loads, so they stay instant. ---
const cli = parseArgs(process.argv);
// help/version win over a parse error (GNU behavior: `tfm --help --bogus` helps)
if (cli.help) {
  console.log(usageText());
  process.exit(0);
}
if (cli.version) {
  console.log(`tfm ${pkg.version}`);
  process.exit(0);
}
if (cli.error) {
  console.error(`tfm: ${cli.error}`);
  console.error("try 'tfm --help'");
  process.exit(2);
}
if (cli.config) process.env.TFM_CONFIG = path.resolve(cli.config);

// headless subcommand (`tfm plugins …`, `tfm deps …`) — answers before the TUI
// graph loads
if (cli.command?.name === "plugins") {
  const { runPluginsCli } = await import("./cli/plugins-cli");
  process.exit(await runPluginsCli(cli.command.args));
}
if (cli.command?.name === "deps") {
  const { runDepsCli } = await import("./app/deps-cli");
  process.exit(await runDepsCli(cli.command.args));
}
if (cli.command?.name === "uninstall") {
  const { runUninstallCli } = await import("./cli/uninstall-cli");
  process.exit(await runUninstallCli(cli.command.args));
}

// headless self-update (`tfm --update`) — answers before PATH handling and
// before any wiring
if (cli.update) {
  const { runUpdateCli } = await import("./cli/update-cli");
  process.exit(await runUpdateCli());
}

// launch PATH (`tfm ~/some/path`): chdir before anything resolves the cwd, so
// tabs/history/session all start there. A FILE opens its parent and is then
// selected by the grid. An invalid explicit path is a HARD ERROR (exit 1, no
// boot): the message must stay visible instead of being wiped by the alternate
// screen, and a wrong path is a typo, not "open wherever I happen to be".
// An explicit path also suppresses session restore — the user asked for a
// location, the saved session must not silently win.
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};
let pendingSelect: string | null = null;
let explicitPath = false;
// [ui] exit-cwd "default": the launch directory, captured before the PATH
// chdir below (by quit time process.cwd() is whatever the panes browsed to).
const launchCwd = process.cwd();
const target = cli.paths[0];
if (cli.paths.length > 1) console.error(`tfm: only the first path is used: ${target}`);
if (target === "") fail("tfm: empty path");
if (target) {
  const abs = path.resolve(target);
  let st: Stats | null = null;
  // statSync follows links, so a dangling symlink fails ENOENT even though
  // the link itself sits in its parent: lstat rescues it, and the file
  // branch below opens the parent and selects the link like any launch file.
  let danglingLink = false;
  try {
    st = statSync(abs);
  } catch (err) {
    if ((err as { code?: unknown })?.code === "ENOENT") {
      try {
        danglingLink = lstatSync(abs).isSymbolicLink();
      } catch {}
    }
  }
  if (st === null && !danglingLink) {
    console.error(`tfm: ${target}: no such file or directory`);
    process.exit(1);
  }
  const why = (err: unknown): string => `tfm: ${target}: ${err instanceof Error ? err.message : String(err)}`;
  if (st?.isDirectory()) {
    try {
      process.chdir(abs);
    } catch (err) {
      fail(why(err));
    }
    explicitPath = true;
  } else if (st?.isFile() || danglingLink) {
    try {
      process.chdir(path.dirname(abs));
    } catch (err) {
      fail(why(err));
    }
    // canonicalize via cwd: chdir resolves symlinks, so a symlinked launch dir
    // would otherwise set pendingSelect to a path the grid never uses as a key
    pendingSelect = path.join(process.cwd(), path.basename(abs));
    explicitPath = true;
  } else {
    fail(`tfm: ${target}: not a directory`);
  }
}

// wall-clock start precedes the graph load so the launch toast tells the
// truth about startup (imports were ~200ms of it, silently uncounted before)
const bootStart = performance.now();

const [
  { appendLog, isDebug },
  { wireCore },
  { wireNav },
  { wireChrome },
  { wireGridFoundation },
  { wireFileops },
  { wireGrid },
  { wirePanes },
  { wirePlugins },
  { wireSettings, wireRetheme },
  { wireWatcher, wireBoot, wireDnd, wireResize, wireHoverDrawer },
  { wireMouseResize },
  { wireKeymap },
  { makeQuicklookSession },
] = await Promise.all([
  import("./app/log"),
  import("./wiring/core"),
  import("./wiring/nav"),
  import("./wiring/chrome"),
  import("./wiring/grid-foundation"),
  import("./wiring/fileops"),
  import("./wiring/grid"),
  import("./wiring/panes"),
  import("./wiring/plugins"),
  import("./wiring/settings"),
  import("./wiring/io"),
  import("./wiring/mouse-resize"),
  import("./wiring/keymap"),
  import("./ui/ui-quicklook"),
]);

if (isDebug) appendLog(`tfm starting pid=${process.pid} argv=[${process.argv.slice(1).join(" ")}]`);

// --- core: config, theme, lookup, icon slots, floats, app state, geometry ---
const core = wireCore({
  renderer: () => chrome.renderer,
  clipboard: () => fileops.fileops.clipboard(),
  pendingSelect,
});

// --- CLI overrides: applied on the live config/state before the widgets that
// read them are built. They ride the same live config the f3/f7 toggles and the
// settings rows write (no second override channel), so a later save persists
// them exactly like a toggle would shown in the GUI.
// --view: the active pane's initial mode (per-pane state, not [ui] view-mode).
if (cli.view) core.state.viewMode = cli.view;
// --restore must clear BOTH gates: the explicit-PATH rule below and the
// [ui] restore-session switch, which is off by default.
if (cli.restore === true) core.config.ui.restoreSession = true;
// --preview/--info: the same flags f3/f7 flip; wireChrome reads them once when
// it builds the right-hand panes, so seed them before that. geometry mirrors
// the config here (its boot value was computed inside wireCore).
if (cli.preview) core.config.ui.previewEnabled = true;
if (cli.info) core.config.ui.infoSidebar = true;
if (cli.preview || cli.info) core.geometry.previewEff = core.config.ui.previewWidth;

// --- nav: renderAll, quit, status, history, tabs, session, type-to-search ---
const nav = wireNav({
  core,
  launchCwd,
  getChrome: () => chrome,
  getDnd: () => dnd,
  getGridFoundation: () => gridFoundation,
  getGrid: () => grid,
  getTermHasFocus: () => fileops.terminal.termHasFocus(),
  getTerm: () => fileops.terminal,
  getWatcher: () => watcher,
  getPlugins: () => plugins,
});

// --- chrome: file menu, sidebar, toolbar, renderer boot, notify, dialogs ---
// drag-resize wires after the renderer exists, so the sidebar's press guard
// reads it lazily (null until then = every press is a plain navigation)
let mouseResize: MouseResizeWiring | null = null;
const chrome = await wireChrome({
  core,
  nav,
  getGrid: () => grid,
  getFileops: () => fileops,
  getKeyRouter: () => keymap.keyRouter,
  // network "Connect to Server…" prompt — keymap wires LAST (TDZ seam, same
  // as the getGrid/getFileops getters above)
  getPrompt: () => keymap.prompt,
  finishDrag: () => grid.finishDrag(),
  resizePress: (x) => mouseResize?.edgePress("sidebar", x) ?? false,
  // icon-size slider commits through the config path — retheme wires later
  // (TDZ seam, same as getGrid/getFileops above)
  getRetheme: () => retheme,
});

// graceful shutdown on SIGHUP/SIGTERM/SIGINT (terminal-window close sends
// SIGHUP; SIGTERM is system shutdown, SIGINT ctrl+c). Routed through the SAME
// teardown as the interactive quit: the old signal path exited without
// closeTerminal, so the embedded PTY shell outlived the window (and OpenTUI's
// own exit handler never exits at all — see app/quit.makeSignalShutdown).
const { saveConfig } = await import("./config/config");
const { awaitXattrQueue } = await import("./fs/fsutil");
const { makeSignalShutdown } = await import("./app/quit");
const signalShutdown = makeSignalShutdown(nav.quitSteps, async () => {
  try {
    await saveConfig(core.config);
  } catch {}
  try {
    // bounded drain: a copy that just landed still has resource-fork/tag/
    // quarantine xattrs queued on the background lane, and process.exit would
    // drop them. A stuck xattr spawn must not block quit, so cap the wait.
    await Promise.race([awaitXattrQueue(), new Promise((r) => setTimeout(r, 2000))]);
  } catch {}
});
const shutdown = (signal: string): void => {
  if (isDebug) appendLog(`shutdown: ${signal}`);
  signalShutdown(signal);
};
process.on("SIGHUP", () => shutdown("SIGHUP"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// --- grid foundation: selection + inline rename (before fileops — its ctx
// takes refreshCutVisuals directly) ---
const gridFoundation = wireGridFoundation({
  core,
  nav,
  chrome,
  getGrid: () => grid,
  getFileops: () => fileops,
});

// --- fileops: undo, conflict, progress, copy/move/paste, terminal, trash ---
const fileops = wireFileops({
  core,
  nav,
  chrome,
  gridFoundation,
  finishDrag: () => grid.finishDrag(),
  getPrompt: () => keymap.prompt,
});

// --- plugins: user extensions (after fileops — api context needs selection
// + nav/chrome sinks; before grid — menu entries merge plugin sections;
// before settings — aggregated rows feed the settings model) ---
// getKeymap/getPick close over `keymap`, which wires LAST — wirePlugins
// degrades both via tdzSafe until the keymap exists, so an eager plugin
// calling api.commands()/ui.pick at activate top level gets []/noop instead
// of a TDZ throw (lazy post-boot calls see the full table).
const plugins = await wirePlugins({
  core,
  nav,
  chrome,
  gridFoundation,
  getKeymap: () => ({ commands: () => keymap.keyRouter.commands() }),
  getPick: () => keymap.pick,
  getConfirm: () => fileops.yesNo,
  getPrompt: () => keymap.prompt,
});

// --- grid: preview, mouse pipeline, grid renderer, props, menu entries ---
// grid wires BEFORE dnd (the dnd wiring owns the terminal-capability
// decision), so the fallback-drag seam is a lazy getter over `dnd` — the
// same TDZ pattern as getPick/getRetheme below.
const quicklookSession = makeQuicklookSession();
const grid = wireGrid({
  core,
  nav,
  chrome,
  gridFoundation,
  fileops,
  plugins,
  quicklookSession,
  // getPick closes over `keymap` (wires last) — only called from the
  // "Compress to…" action at interaction time, so the TDZ is long settled
  getPick: () => keymap.pick,
  // a tile press hands the keyboard back from the sidebar (same TDZ seam)
  getKeyRouter: () => keymap.keyRouter,
  // retheme wires after grid — only called from "Open in New Pane" at
  // interaction time, same settled-TDZ seam
  getRetheme: () => retheme,
  // fallback drag (no-mouse terminals): a long-press picks up the selection
  // and arms the EXISTING drop pipeline, so the next folder click moves it.
  // Built in wireDnd (which owns the capability decision) and read here at
  // press time — null = today's behavior unchanged on SGR/OSC-72 terminals.
  // call it (not return the function): the grid invokes ctx.fallbackDrag?.()
  // at press time, so this getter must yield the resolved fallback object
  getFallbackDrag: () => dnd.fallbackDrag(),
});

// --- panes: layout-tree DOM + per-leaf grid scrollers (wires AFTER grid so
// every per-leaf widget exists before a new column is built) ---
const panes = wirePanes({
  core,
  nav,
  chrome,
  gridFoundation,
  grid,
  fileops,
});

// --- settings: settings model + esc menu ---
// getPrompt closes over `keymap`, which wires LAST — only called from
// post-boot installer rows, so the TDZ is settled by first use (same seam
// as wirePlugins' getKeymap/getPick above).
let updates: UpdateWiring | null = null;
const settings = wireSettings({
  core,
  nav,
  chrome,
  grid,
  plugins,
  getRetheme: () => retheme,
  getPrompt: () => keymap.prompt,
  getUpdates: () => updates,
});

// --- watcher → boot → retheme: the boot sequence starts between the esc-menu
// and the retheme wiring, exactly like the old flat wiring ---
const watcher = wireWatcher({
  core,
  getNav: () => nav,
  getGridFoundation: () => gridFoundation,
  getGrid: () => grid,
});

// hover drawer BEFORE boot: it collapses panels at construction and publishes
// the collapsed effective widths, so the boot sequence's first renderAll and
// the first grid build already use them
const hover = wireHoverDrawer({
  core,
  chrome,
  fileops,
  gridFoundation,
  grid,
  resizing: () => mouseResize?.active() ?? false,
});

wireBoot({
  core,
  nav,
  chrome,
  gridFoundation,
  grid,
  fileops,
  bootStart,
  // an explicit PATH suppresses session restore (the user asked for a location);
  // --restore/--no-restore override that rule both ways
  skipSessionRestore: cli.restore === null ? explicitPath : !cli.restore,
  mountSlots: () => plugins.mountSlots(),
  afterLayout: () => {
    hover.refresh();
    // --terminal: the boot layout owns the pane host, so open it once the
    // layout is mounted (openTerminalHere no-ops on a missing host)
    if (cli.terminal) fileops.terminal.openTerminalHere();
  },
  playSidebarIntro: () => chrome.sidebarIntro.play(),
  playTopbarIntro: () => chrome.topbarIntro.play(),
  // system theme: terminal colors land before the first layout bakes them in
  applyBootSystemTheme: () => settings.systemTheme.applyBootSystemTheme(),
});

const retheme = wireRetheme({
  core,
  nav,
  chrome,
  fileops,
  settings,
  getHover: () => hover,
  getPanes: () => panes,
  // keymap wires last — deferred like every other backward reference
  getKeymap: () => keymap,
  getGrid: () => grid,
  getGridFoundation: () => gridFoundation,
  // [ui] vim: the binds merge live onto config.keys, so flipping the toggle
  // must re-merge AND persist — hand the merge fn over here as a getter so
  // the retheme hook runs it on every applyConfig (same path as the GUI row)
  getVimApply: () => keymap.applyVimBinds,
});

// --- dnd (OSC 72) + resize + keyboard router ---
const dnd = wireDnd({
  core,
  nav,
  chrome,
  gridFoundation,
  grid,
  fileops,
});

wireResize({
  core,
  nav,
  chrome,
  fileops,
  busy: () => mouseResize?.active() ?? (gridDrag.active || toolbarDrag.active),
});

// drag-resize (opt-in per target): one gesture machine on the renderer root,
// built after the renderer (chrome) and the drawer it must not fight
mouseResize = wireMouseResize({
  core,
  chrome,
  gridFoundation,
  grid,
  getRetheme: () => retheme,
});

const keymap = wireKeymap({
  core,
  nav,
  chrome,
  gridFoundation,
  grid,
  fileops,
  settings,
  plugins,
  quicklookSession,
  getRetheme: () => retheme,
});

// system theme live-follow: terminal palette switches (kitty theme change)
// re-derive through applyConfig — a no-op unless [ui] follow-terminal is on
settings.systemTheme.followSystemTheme();

// --- startup update check: LAST, fire-and-forget. Nothing above depends on it,
// so its presence cannot reorder the load-bearing wiring; it never blocks boot. ---
const { wireUpdate } = await import("./wiring/update");
updates = wireUpdate({
  check: core.config.update.check,
  notify: chrome.notify,
  confirm: fileops.yesNo.confirm,
  repaint: () => settings.escMenu.renderMenuContent(),
});
