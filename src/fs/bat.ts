// --- bat preview leaf: OPTIONAL external highlighter for the text preview
// (sidebar pane + quicklook float share ui-preview's renderInto, so one
// seam covers both). When a `bat`/`batcat` binary exists on the system it
// renders the file with bat's own theme/syntax; otherwise callers fall back
// to the tree-sitter CodeRenderable path unchanged. Discovery is memoized
// (Bun.which per focus move would be silly).
// Pure argv builder keeps the spawn testable without a binary (ANSI ->
// StyledText conversion lives in ../ui/bat-ansi, the renderer layer).
// $TFM_BAT pins a specific binary (PATH name, or a runnable path —
// absolute, or relative to tfm's start directory: index.ts chdirs
// before the first preview, so ./mybat resolves there) — the ops
// seam for "preview with THIS bat version", same pattern as $TFM_FFMPEG.
// The [ui] bat-preview toggle (config) turns the whole feature off.
import { accessSync, constants, statSync } from "node:fs";
import type { WrapMode } from "../config/config-schema";

export type WhichFn = (name: string) => string | null;

const isRunnable = (p: string): boolean => {
  try {
    // X_OK alone passes directories; a directory pin must fall through
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// "bat" everywhere except Debian/Ubuntu, where the binary is `batcat`
// (bat conflicts with an unrelated package there). Order matters. A pinned
// $TFM_BAT (runnable path — absolute or relative to tfm's start directory
// (post-chdir, see header) — or a PATH name via which) wins over
// both; an unresolvable pin falls through to the normal discovery.
export const resolveBat = (
  which: WhichFn = Bun.which,
  override: string | undefined = process.env.TFM_BAT,
): string | null => {
  if (override) {
    const pinned = override.includes("/") ? (isRunnable(override) ? override : null) : which(override);
    if (pinned) return pinned;
  }
  return which("bat") ?? which("batcat") ?? null;
};

// app theme preset name -> bat's bundled theme, ONLY where bat ships an
// exact equivalent (bat 0.27 `--list-themes`). Unmapped presets (and
// custom/user themes, which have no preset name) return null: bat then
// uses the BAT_THEME env theme if set, else its default — --no-config
// ignores the config file, so a config-file --theme never applies here.
// A bat too
// old to ship a mapped theme warns and uses its default theme (exit 0),
// so colors drift to bat's default instead of falling back — degraded,
// never blank. Every mapped name is covered by a real-binary test.
// (GitHub preset intentionally unmapped: bat's GitHub theme is light,
// near-invisible on tfm's dark GitHub background.)
const BAT_THEMES: Record<string, string> = {
  "Tokyo Night": "tokyonight_night",
  Catppuccin: "Catppuccin Mocha",
  Frappe: "Catppuccin Frappe",
  Macchiato: "Catppuccin Macchiato",
  Dracula: "Dracula",
  Gruvbox: "gruvbox-dark",
  Monokai: "Monokai Extended",
  Nord: "Nord",
  "One Dark": "OneHalfDark",
  Solarized: "Solarized (dark)",
  Zenburn: "zenburn",
};

export const batThemeFor = (presetName: string | null | undefined): string | null => {
  const key = presetName ?? "";
  // hasOwn: a plain lookup returns Object.prototype members ("toString",
  // "constructor") for adversarial preset names
  return Object.hasOwn(BAT_THEMES, key) ? (BAT_THEMES[key] ?? null) : null;
};

let cachedBat: string | null | undefined;
// !== undefined (not ??=): a null discovery must stick too, or every
// preview on a bat-less system re-scans PATH twice
export const findBat = (): string | null => {
  if (cachedBat === undefined) cachedBat = resolveBat();
  return cachedBat;
};

const BAT_WRAP: Record<WrapMode, string> = { none: "never", char: "character", word: "word" };

// Pinned flags: bat reads user config/env (paging, theme, style, width,
// language, syntax maps, tab width) that must not leak into a pane —
// --no-config ignores the user's bat config file (the BAT_THEME env
// still applies; a config-file theme does not), paging off,
// color+decorations forced on (the output is parsed, not printed), our
// width/wrap/tab wins. --theme appears only when batTheme (the already
// mapped bat theme, resolved by the caller via batThemeFor) is non-null,
// so the preview follows the app theme where possible and the BAT_THEME
// env/default theme everywhere else. `--` guards dash-leading
// filenames. --line-range bounds lines; runBatOnce additionally caps
// output bytes (a broken bat looping on stdout must not OOM the pane).
export const batArgs = (filePath: string, width: number, wrap: WrapMode, batTheme?: string | null): string[] => {
  return [
    "--no-config",
    "--color=always",
    "--decorations=always",
    "--paging=never",
    "--style=numbers",
    ...(batTheme ? [`--theme=${batTheme}`] : []),
    `--terminal-width=${Math.max(8, Math.floor(width))}`,
    `--wrap=${BAT_WRAP[wrap]}`,
    "--tabs=4",
    "--line-range=1:2000",
    "--",
    filePath,
  ];
};

// Spawn bat for one preview. Returns ANSI-styled output, or null on ANY
// failure (no binary, nonzero exit, timeout, spawn error) — null means the
// caller renders through the existing path, so a broken bat install can
// never blank the pane. Privileged files fail here exactly like a plain
// read; the caller's sudo-cat fallback still applies downstream.
// one in-flight spawn per exact argv: sidebar and quicklook preview
// the same file through separate surfaces, and rapid focus moves
// re-render faster than bat exits — share the promise, stack no spawns
const inflight = new Map<string, Promise<string | null>>();

export const runBat = (
  filePath: string,
  width: number,
  wrap: WrapMode,
  bin: string | null = findBat(),
  batTheme?: string | null,
): Promise<string | null> => {
  if (!bin) return Promise.resolve(null);
  const key = [bin, ...batArgs(filePath, width, wrap, batTheme)].join("\0");
  const existing = inflight.get(key);
  if (existing) return existing;
  const pending = runBatOnce(filePath, width, wrap, bin, batTheme).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, pending);
  return pending;
};

// hard cap on buffered bat stdout: timeout bounds time, not bytes
const MAX_BAT_OUTPUT_BYTES = 8 * 1024 * 1024;

const runBatOnce = async (
  filePath: string,
  width: number,
  wrap: WrapMode,
  bin: string | null = findBat(),
  batTheme?: string | null,
): Promise<string | null> => {
  if (!bin) return null;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  try {
    proc = Bun.spawn([bin, ...batArgs(filePath, width, wrap, batTheme)], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: 3000,
      env: { ...process.env, BAT_PAGING: "never" },
    });
    // pre-attach a catch: paths that never await proc.exited (reader
    // throw, past the deadline) must not surface unhandled rejections
    void proc.exited.catch(() => {});
    // stream with a byte cap, kill past it: a broken bat emitting in a
    // tight loop fills memory inside the 3s window if fully buffered
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    // hard deadline: the spawn timeout alone does not unblock this reader
    // when a grandchild still holds the pipe open (sh -> sleep), so kill
    // the process AND cancel the reader at 3s
    const killHard = (): void => {
      try {
        proc?.kill("SIGKILL");
      } catch {}
    };
    let deadlineFired = false;
    const deadline = setTimeout(() => {
      deadlineFired = true;
      // SIGKILL: a child ignoring SIGTERM must not hold this promise open
      killHard();
      void reader.cancel().catch(() => {});
    }, 3000);
    const parts: Uint8Array[] = [];
    let total = 0;
    let capped = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BAT_OUTPUT_BYTES) {
          capped = true;
          break;
        }
        parts.push(value);
      }
    } finally {
      clearTimeout(deadline);
      if (capped) {
        killHard();
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }
    // grace race: even SIGKILLed, never hang the preview on a child that
    // somehow refuses to settle (uninterruptible sleep)
    let grace: ReturnType<typeof setTimeout> | undefined;
    let code: number | null = null;
    try {
      code = await Promise.race([
        proc.exited,
        new Promise<null>((resolve) => {
          grace = setTimeout(() => resolve(null), 1000);
        }),
      ]);
    } finally {
      if (grace) clearTimeout(grace);
    }
    // deadlineFired: the reader loop ended via cancel, so parts may be a
    // truncated prefix even if the child then exited 0 — fall back whole
    if (capped || deadlineFired || code !== 0) return null;
    const out = new TextDecoder().decode(Buffer.concat(parts));
    return out || null;
  } catch {
    // reader-throw path never reaches the exited await: kill the child
    // here instead of abandoning it to the spawn timeout
    try {
      proc?.kill("SIGKILL");
    } catch {}
    return null;
  }
};
