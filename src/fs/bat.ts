// --- bat preview leaf: OPTIONAL external highlighter for the text preview
// (sidebar pane + quicklook float share ui-preview's renderInto, so one
// seam covers both). When a `bat`/`batcat` binary exists on the system it
// renders the file with bat's own theme/syntax; otherwise callers fall back
// to the tree-sitter CodeRenderable path unchanged. Discovery is memoized
// (Bun.which per focus move would be silly).
// Pure argv builder + ANSI parser keep the spawn testable without a binary.
// $TFM_BAT pins a specific binary (PATH name, or a runnable path —
// absolute, or relative to tfm's start directory: index.ts chdirs
// before the first preview, so ./mybat resolves there) — the ops
// seam for "preview with THIS bat version", same pattern as $TFM_FFMPEG.
// The [ui] bat-preview toggle (config) turns the whole feature off.
import { accessSync, constants, statSync } from "node:fs";
import { RGBA, StyledText, TextAttributes, type TextChunk } from "@opentui/core";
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
// width/wrap/tab wins. --theme appears only
// when the app preset maps to a bat-bundled equivalent (batThemeFor), so
// the preview follows the app theme where possible and the BAT_THEME
// env/default theme everywhere else. `--` guards dash-leading
// filenames. --line-range bounds lines; runBatOnce additionally caps
// output bytes (a broken bat looping on stdout must not OOM the pane).
export const batArgs = (filePath: string, width: number, wrap: WrapMode, themeName?: string | null): string[] => {
  const theme = batThemeFor(themeName);
  return [
    "--no-config",
    "--color=always",
    "--decorations=always",
    "--paging=never",
    "--style=numbers",
    ...(theme ? [`--theme=${theme}`] : []),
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
  themeName?: string | null,
): Promise<string | null> => {
  if (!bin) return Promise.resolve(null);
  const key = [bin, ...batArgs(filePath, width, wrap, themeName)].join("\0");
  const existing = inflight.get(key);
  if (existing) return existing;
  const pending = runBatOnce(filePath, width, wrap, bin, themeName).finally(() => {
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
  themeName?: string | null,
): Promise<string | null> => {
  if (!bin) return null;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  try {
    proc = Bun.spawn([bin, ...batArgs(filePath, width, wrap, themeName)], {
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

// --- ANSI SGR -> OpenTUI StyledText. bat emits 256-color / truecolor SGR
// per token plus line-number decorations; OpenTUI has no ANSI parser (core
// only strips ANSI for paste), so convert the subset bat actually produces:
// reset, bold/dim/italic/underline/inverse/strikethrough (+ their clears),
// basic + bright 30-37/40-47/90-97/100-107, 38;5/48;5, 38;2/48;2, 39/49.
// Other CSI/OSC sequences are consumed and dropped. Text passes through. ---
type SgrState = { fg: RGBA | undefined; bg: RGBA | undefined; attr: number };

const inByteRange = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 255;

// extended-color operand: only a plain decimal digit string parses;
// empty/missing/hex/signed input is INVALID (NaN), not Number()'s lax
// coercion ("38;5;" must not apply palette index 0, "0x10" no palette 16)
const operandNum = (s: string | undefined): number => (s === undefined || !/^\d+$/.test(s) ? Number.NaN : Number(s));

const applySgr = (cur: SgrState, raw: string): void => {
  // segments split on ";"; an empty segment (or wholly empty params) is
  // code 0 (reset semantics). Colon sub-parameters (38:5:n,
  // 38:2:<colorspace>:r:g:b) ride inside one segment and never touch the
  // following segments. Extended-color operands outside 0..255 are
  // skipped, never thrown on: RGBA.fromIndex throws RangeError there,
  // and a throw here would blank the preview instead of falling back.
  const segments = raw.split(";");
  for (let i = 0; i < segments.length; i++) {
    const colon = (segments[i] ?? "").split(":");
    const code = colon[0] === "" || colon[0] === undefined ? 0 : operandNum(colon[0]);
    // 58 = underline color: consume its operands exactly like 38/48 or
    // they leak back as fresh codes (58;5;1 turned text bold) — discarded,
    // TextChunk has no underline-color field
    if (code === 38 || code === 48 || code === 58) {
      const setColor = (c: RGBA): void => {
        if (code === 38) cur.fg = c;
        else if (code === 48) cur.bg = c;
      };
      if (colon.length > 1) {
        const colonMode = operandNum(colon[1]);
        if (colonMode === 5) {
          const n = operandNum(colon[2]);
          if (inByteRange(n)) setColor(RGBA.fromIndex(n));
        } else if (colonMode === 2) {
          // 38:2:<colorspace>:r:g:b (6 parts) or 38:2:r:g:b (5, no colorspace)
          const off = colon.length >= 6 ? 3 : 2;
          const r = operandNum(colon[off]);
          const g = operandNum(colon[off + 1]);
          const b = operandNum(colon[off + 2]);
          if (inByteRange(r) && inByteRange(g) && inByteRange(b)) setColor(RGBA.fromInts(r, g, b));
        }
        continue;
      }
      const mode = operandNum(segments[i + 1]);
      if (mode === 5) {
        const n = operandNum(segments[i + 2]);
        if (inByteRange(n)) setColor(RGBA.fromIndex(n));
        // consume operands even when invalid/incomplete, so they are
        // never re-read as fresh codes (the 2->DIM, 0->reset leak)
        i += 2;
      } else if (mode === 2) {
        // bat/syntect dialect only: 38;2;r;g;b. The ITU spelling
        // 38;2;<colorspace>;r;g;b is never emitted by bat, and with
        // trailing codes its operand count is ambiguous — guessing
        // sequence-final ITU misparsed fg+attribute sequences
        // leftovers as fresh codes. Always consume 4.
        const r = operandNum(segments[i + 2]);
        const g = operandNum(segments[i + 3]);
        const b = operandNum(segments[i + 4]);
        if (inByteRange(r) && inByteRange(g) && inByteRange(b)) setColor(RGBA.fromInts(r, g, b));
        i += 4;
      } else {
        // invalid mode (58;1, 38;0): operand arity is unknowable, so
        // drop the REST of the sequence — re-reading operands as fresh
        // codes would leak bold/reset/dim out of a malformed color
        break;
      }
      continue;
    }
    if (code === 0) {
      cur.fg = undefined;
      cur.bg = undefined;
      cur.attr = 0;
    } else if (code === 1) cur.attr |= TextAttributes.BOLD;
    else if (code === 2) cur.attr |= TextAttributes.DIM;
    else if (code === 3) cur.attr |= TextAttributes.ITALIC;
    else if (code === 4) cur.attr |= TextAttributes.UNDERLINE;
    else if (code === 7) cur.attr |= TextAttributes.INVERSE;
    else if (code === 9) cur.attr |= TextAttributes.STRIKETHROUGH;
    else if (code === 22) cur.attr &= ~(TextAttributes.BOLD | TextAttributes.DIM);
    else if (code === 23) cur.attr &= ~TextAttributes.ITALIC;
    else if (code === 24) cur.attr &= ~TextAttributes.UNDERLINE;
    else if (code === 27) cur.attr &= ~TextAttributes.INVERSE;
    else if (code === 29) cur.attr &= ~TextAttributes.STRIKETHROUGH;
    else if (code === 39) cur.fg = undefined;
    else if (code === 49) cur.bg = undefined;
    else if (code >= 30 && code <= 37) cur.fg = RGBA.fromIndex(code - 30);
    else if (code >= 90 && code <= 97) cur.fg = RGBA.fromIndex(code - 90 + 8);
    else if (code >= 40 && code <= 47) cur.bg = RGBA.fromIndex(code - 40);
    else if (code >= 100 && code <= 107) cur.bg = RGBA.fromIndex(code - 100 + 8);
  }
};

export const ansiToStyledText = (ansi: string): StyledText => {
  const cur: SgrState = { fg: undefined, bg: undefined, attr: 0 };
  const chunks: TextChunk[] = [];
  let buf = "";
  const flush = (): void => {
    if (!buf) return;
    const chunk: TextChunk = { __isChunk: true, text: buf };
    if (cur.fg) chunk.fg = cur.fg;
    if (cur.bg) chunk.bg = cur.bg;
    if (cur.attr) chunk.attributes = cur.attr;
    chunks.push(chunk);
    buf = "";
  };
  for (let i = 0; i < ansi.length; i++) {
    const ch = ansi[i];
    if (ch !== "\x1b") {
      buf += ch;
      continue;
    }
    const next = ansi[i + 1];
    if (next === "[") {
      let j = i + 2;
      while (j < ansi.length && !/[\x40-\x7e]/.test(ansi[j] ?? "")) j++; // ECMA-48 final-byte range 0x40-0x7e
      if (ansi[j] === "m") {
        flush();
        applySgr(cur, ansi.slice(i + 2, j));
      }
      i = j;
    } else if (next === "]") {
      // OSC (hyperlinks etc.): consume through BEL or ST, drop it
      let j = i + 2;
      while (j < ansi.length && ansi[j] !== "\x07" && !(ansi[j] === "\x1b" && ansi[j + 1] === "\\")) j++;
      i = ansi[j] === "\x1b" ? j + 1 : j;
    } else {
      i++; // stray ESC: drop it and the following byte
    }
  }
  flush();
  return new StyledText(chunks);
};
