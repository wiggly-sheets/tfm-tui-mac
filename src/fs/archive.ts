import type { ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { errMessage } from "../lib/uiutil";
import path from "node:path";
import { spawnSafe } from "./spawn-safe";
import { isDarwin } from "./darwin";
import { pathOccupied } from "./fsutil";
import { JS_ARCHIVE_MEMORY_LIMIT, readZipEntries, runJsArchive } from "./archive-js";
import type {
  ArchiveFormat,
  ArchiveRun,
  ArchiveRunOpts,
  ArchiveRunResult,
  ArchiveTaskRun,
  CompressionFormat,
  SpawnFn,
  ToolSpec,
  WhichFn,
} from "./archive-types";

// --- Archive engine: extension -> format detection, exact argv for tar/unzip/
// zip/7z, listing for a total count, and a line-streaming child runner. Pure
// (spawn/which injectable) so tests never shell out; fileops owns the
// orchestration (conflict/undo/progress). Single-file compressed streams
// (bare .gz/.xz/…) are deliberately out of scope — everything here is a
// multi-entry archive. One FORMATS table drives detection, availability, argv,
// labels and the fallback lane so a new format is a single row. ---

// shared engine types live in the leaf ./archive-types; re-exported so every
// importer of ./archive is unchanged
export type {
  ArchiveFormat,
  ArchiveRun,
  ArchiveRunOpts,
  ArchiveRunResult,
  ArchiveTask,
  ArchiveTaskRun,
  CompressionFormat,
  ToolSpec,
  WhichFn,
} from "./archive-types";

type FormatDef = {
  fmt: ArchiveFormat;
  // primary extension: the picker's output suffix (case kept for `compress`)
  ext: string;
  // every suffix that detects this format, primary first. Lowercase, because
  // detection lowercases the filename. The bare single-stream extensions
  // (.gz, .xz, …) are intentionally absent — one member is not an archive.
  suffixes: string[];
  hint: string;
  kind: "tar" | "zip" | "7z";
  // tar argv filter used for create AND extract AND list (GNU tar needs it on
  // extract for -I filters — lz4/brotli are not auto-detected)
  filter: string[];
  // native binaries the spawn lane needs; [] = any zip tool (zipCreateTool)
  need: string[];
  // a pure-JS lane exists (Bun.Archive for tar/tar.gz, fflate for zip). The
  // rest route through their binary or are unavailable.
  js: boolean;
};

// picker order: most common first. ONE row per format drives detection,
// availability, argv, labels and the fallback lane.
const FORMATS: FormatDef[] = [
  {
    fmt: "tar.gz",
    ext: ".tar.gz",
    suffixes: [".tar.gz", ".tgz"],
    hint: "gzip",
    kind: "tar",
    filter: ["-z"],
    need: ["tar", "gzip"],
    js: true,
  },
  { fmt: "zip", ext: ".zip", suffixes: [".zip"], hint: "zip", kind: "zip", filter: [], need: [], js: true },
  {
    fmt: "7z",
    ext: ".7z",
    suffixes: [".7z"],
    hint: "7z",
    kind: "7z",
    filter: [],
    need: ["7z", "7za", "7zr", "7zz"],
    js: false,
  },
  {
    fmt: "rar",
    ext: ".rar",
    suffixes: [".rar"],
    hint: "7z",
    kind: "7z",
    filter: [],
    need: ["7z", "7za", "7zr", "7zz"],
    js: false,
  },
  {
    fmt: "tar",
    ext: ".tar",
    suffixes: [".tar"],
    hint: "tar (no compression)",
    kind: "tar",
    filter: [],
    need: ["tar"],
    js: true,
  },
  {
    fmt: "tar.xz",
    ext: ".tar.xz",
    suffixes: [".tar.xz", ".txz"],
    hint: "xz",
    kind: "tar",
    filter: ["-J"],
    need: ["tar", "xz"],
    js: false,
  },
  {
    fmt: "tar.bz2",
    ext: ".tar.bz2",
    suffixes: [".tar.bz2", ".tbz2", ".tbz"],
    hint: "bzip2",
    kind: "tar",
    filter: ["-j"],
    need: ["tar", "bzip2"],
    js: false,
  },
  {
    fmt: "tar.zst",
    ext: ".tar.zst",
    suffixes: [".tar.zst", ".tzst"],
    hint: "zstd",
    kind: "tar",
    filter: ["--zstd"],
    need: ["tar", "zstd"],
    js: false,
  },
  {
    fmt: "tar.lzma",
    ext: ".tar.lzma",
    suffixes: [".tar.lzma"],
    hint: "lzma",
    kind: "tar",
    filter: ["--lzma"],
    need: ["tar", "lzma"],
    js: false,
  },
  {
    fmt: "tar.lz4",
    ext: ".tar.lz4",
    suffixes: [".tar.lz4"],
    hint: "lz4",
    kind: "tar",
    filter: ["-I", "lz4"],
    need: ["tar", "lz4"],
    js: false,
  },
  {
    fmt: "tar.br",
    ext: ".tar.br",
    suffixes: [".tar.br"],
    hint: "brotli",
    kind: "tar",
    filter: ["-I", "brotli"],
    need: ["tar", "brotli"],
    js: false,
  },
  {
    fmt: "tar.lz",
    ext: ".tar.lz",
    suffixes: [".tar.lz"],
    hint: "lzip",
    kind: "tar",
    filter: ["--lzip"],
    need: ["tar", "lzip"],
    js: false,
  },
  {
    fmt: "tar.lzo",
    ext: ".tar.lzo",
    suffixes: [".tar.lzo"],
    hint: "lzop",
    kind: "tar",
    filter: ["--lzop"],
    need: ["tar", "lzop"],
    js: false,
  },
  {
    fmt: "tar.Z",
    ext: ".tar.Z",
    suffixes: [".tar.z"],
    hint: "compress",
    kind: "tar",
    filter: ["-Z"],
    need: ["tar", "compress"],
    js: false,
  },
];

const DEF = new Map<ArchiveFormat, FormatDef>(FORMATS.map((d) => [d.fmt, d]));

// FORMATS is the single source of truth and DEF is built from it, so a miss
// means the two drifted — a programming error, never a caller's input. Named
// accessor so every read is one call instead of an assertion.
const defOf = (fmt: ArchiveFormat): FormatDef => {
  const d = DEF.get(fmt);
  if (!d) throw new Error(`archive: no definition for format ${fmt}`);
  return d;
};

// the one binary to name when no lane is left. tar-family rows list the codec
// second (need = [tar, codec]); 7-Zip's aliases collapse to "7z".
const installHint = (def: FormatDef): string =>
  def.kind === "7z" ? "7z" : (def.need[1] ?? def.need[0] ?? "zip/unzip/7z");

// longest suffix first: `.tar.lzma` must beat `.tar.lz`, `.tar.zst` beat
// `.tar.z` (two equal-length suffixes can never both match one name)
const SUFFIXES = FORMATS.flatMap((d) => d.suffixes.map((s) => [s, d.fmt] as const)).sort(
  (a, b) => b[0].length - a[0].length,
);

export const detectArchiveFormat = (file: string): ArchiveFormat | null => {
  const lower = file.toLowerCase();
  for (const [suffix, fmt] of SUFFIXES) {
    if (lower.endsWith(suffix)) return fmt;
  }
  return null;
};

// create and extract prefer different zip tools: `zip` writes, `unzip` reads,
// 7z does both as the fallback. Darwin: ditto extracts when neither unzip
// nor 7z exists (ditto ships macOS; it can't list, so listing still needs
// unzip/7z — a ditto-only machine extracts with a 0 total, honestly).
// 7-Zip ships under several names: `7z` (Windows/Arch), `7za` (static),
// `7zr` (embedded), `7zz` (Homebrew sevenzip). The argv is identical for all
// of them, so pick the first that exists and use it as the tool name.
// Returns null when none are installed — NEVER treat a default string as
// "available" (that made every zip check pass on a bare machine).
// sevenZipArgv is the only place allowed to fall back, and only while building
// the argv of a lane the caller already probed.
const sevenZipBin = (which: WhichFn): string | null => ["7z", "7za", "7zr", "7zz"].find((b) => which(b)) ?? null;
const sevenZipArgv = (which: WhichFn): string => sevenZipBin(which) ?? "7z";
const zipCreateTool = (which: WhichFn): string | null => (which("zip") ? "zip" : sevenZipBin(which));
const zipExtractTool = (which: WhichFn, platform: string = process.platform): string | null =>
  which("unzip") ? "unzip" : isDarwin(platform) && which("ditto") ? "ditto" : sevenZipBin(which);

// does the native lane exist? create and extract pick different zip tools;
// every other format needs its whole `need` list.
const hasNative = (def: FormatDef, mode: "create" | "extract", which: WhichFn, platform: string): boolean =>
  def.kind === "zip"
    ? (mode === "create" ? zipCreateTool(which) : zipExtractTool(which, platform)) !== null
    : def.kind === "7z"
      ? sevenZipBin(which) !== null
      : def.need.every((b) => which(b) !== null);

const listTool = (fmt: ArchiveFormat, which: WhichFn, platform: string = process.platform): string => {
  const def = defOf(fmt);
  if (def.kind === "tar") return "tar";
  if (def.kind === "7z") return sevenZipArgv(which);
  return zipExtractTool(which, platform) ?? sevenZipArgv(which);
};

// bsdtar (macOS) rejects GNU `-I prog` filters and needs no filter on read
// (auto-detects — probed); `-a` picks the codec from the output suffix on
// create. --zstd/--lzma/--lzip/-z/-j/-J/-Z are real bsdtar flags (probed).
const darwinTarFilter = (filter: string[]): string[] => (filter[0] === "-I" ? ["-a"] : filter);

export const extractPlan = (
  fmt: ArchiveFormat,
  file: string,
  destDir: string,
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): ToolSpec => {
  const def = defOf(fmt);
  const darwin = isDarwin(platform);
  if (def.kind === "tar")
    // -v: emit entry names so the file-count progress bar advances
    // --no-same-owner: extracting as non-root otherwise warns/fails on ownership
    // (no absolute-path flag: GNU/bsdtar both strip leading / by default, and
    // the escape snapshot below catches any tool that doesn't)
    return {
      tool: "tar",
      args: ["-x", "-v", ...(darwin ? [] : def.filter), "-f", file, "-C", destDir, "--no-same-owner"],
    };
  // -bb1: one line per entry — plain `7z x` emits a fixed header no matter
  // the entry count, freezing the file-count bar at 0 (same class as tar -v).
  // -bso2: the entry log goes to stderr (unbuffered) — 7z block-buffers piped
  // stdout, so without it every line arrives at exit and the bar sits at 0/N
  // then jumps to done (probed; tar -v and unzip flush per entry and need nothing)
  if (def.kind === "7z") return { tool: sevenZipArgv(which), args: ["x", "-bb1", "-bso2", "-y", `-o${destDir}`, file] };
  const tool = zipExtractTool(which, platform);
  // ditto (darwin fallback): extract-only, no list/progress lines — the op
  // proceeds with a 0 total instead of failing a machine that can do the work
  if (tool === "ditto") return { tool: "ditto", args: ["-x", "-k", file, destDir] };
  return tool === "unzip"
    ? { tool: "unzip", args: ["-o", file, "-d", destDir] }
    : { tool: sevenZipArgv(which), args: ["x", "-bb1", "-bso2", "-y", `-o${destDir}`, file] };
};

export const listArgs = (
  fmt: ArchiveFormat,
  file: string,
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): string[] => {
  const def = defOf(fmt);
  if (def.kind === "tar") return ["-t", ...(isDarwin(platform) ? [] : def.filter), "-f", file];
  if (def.kind === "7z") return ["l", "-ba", file];
  return zipExtractTool(which, platform) === "unzip" ? ["-Z1", file] : ["l", "-ba", file];
};

export const compressionExt = (fmt: CompressionFormat): string => defOf(fmt).ext;
export const compressionHint = (fmt: CompressionFormat): string => defOf(fmt).hint;

// -C <parent> + basenames: the archive stores the selected entries relative to
// their common parent, never absolute paths (tar strips leading / with a warning)
export const compressPlan = (
  fmt: CompressionFormat,
  outFile: string,
  names: string[],
  parent: string,
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): ToolSpec => {
  const def = defOf(fmt);
  // a name starting with "-" would otherwise be parsed as an option (tar -v,
  // --files-from=…): tar/7z get an explicit `--`, zip an escaped "./" operand
  if (def.kind === "tar") {
    const filter = isDarwin(platform) ? darwinTarFilter(def.filter) : def.filter;
    return { tool: "tar", args: ["-c", ...filter, "-v", "-f", outFile, "-C", parent, "--", ...names] };
  }
  // -bb1: one `+ name` line per added file — `zip -r` is chatty by default
  // but 7z is not, and without it the file-count bar never advances.
  // -bso2: same piped-stdout freeze as extract (entry log to stderr, live).
  if (def.kind === "7z")
    return { tool: sevenZipArgv(which), args: ["a", "-bb1", "-bso2", "-t7z", "-y", outFile, "--", ...names] };
  const zipNames = names.map((n) => (n.startsWith("-") ? `./${n}` : n));
  if (zipCreateTool(which) === "zip") {
    const args = ["-r", outFile, ...zipNames];
    // `zip -r` has no stream switch and block-buffers piped stdout (same
    // end-batched freeze 7z needed -bso2 for) — unwrap with stdbuf when present
    // (LD_PRELOAD failure still runs the command, so worst case is today's
    // behavior). Without stdbuf the plain spec runs: degraded, never failed.
    return which("stdbuf") ? { tool: "stdbuf", args: ["-o0", "-e0", "zip", ...args] } : { tool: "zip", args };
  }
  return { tool: sevenZipArgv(which), args: ["a", "-bb1", "-bso2", "-tzip", "-y", outFile, "--", ...zipNames] };
};

// --- fallback lanes: tar/tar.gz/zip work with no system tools (Bun.Archive
// + fflate); 7z and the exotic tar filters stay host-gated (no pure-JS 7z
// exists, and those users already install toolchains). The `js` flag in
// FORMATS is the single record of which formats have one. ---

export type ArchiveLane = "spawn" | "js" | "unavailable";

// the ONE lane decision: native tool -> spawn, else the js engine, else refuse
export const selectArchiveLane = (
  fmt: ArchiveFormat,
  mode: "create" | "extract",
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): ArchiveLane => {
  const def = defOf(fmt);
  if (hasNative(def, mode, which, platform)) return "spawn";
  return def.js ? "js" : "unavailable";
};

export const availableCompressionFormats = (which: WhichFn = Bun.which): CompressionFormat[] =>
  // tar/tar.gz/zip always show: the js fallback covers a tool-less machine
  // (7z and exotic tar filters still need their binaries and hide without).
  // rar is read-only (7z cannot create it) so it never appears as a target.
  FORMATS.filter(
    (d): d is FormatDef & { fmt: CompressionFormat } =>
      d.fmt !== "rar" && selectArchiveLane(d.fmt, "create", which) !== "unavailable",
  ).map((d) => d.fmt);

export const canExtract = (file: string, which: WhichFn = Bun.which, platform: string = process.platform): boolean => {
  const fmt = detectArchiveFormat(file);
  return fmt ? selectArchiveLane(fmt, "extract", which, platform) !== "unavailable" : false;
};

// entry count for the js lanes (no tool to ask): walk the container headers
// directly. Both never throw — like listArchiveEntries, corruption yields 0
// so the op proceeds with no total instead of dying on a count.

// one member of a container: the browser's row (name/isDir/size) and the
// preview reader's key. `name` is normalized — "/" separated, no leading "./",
// no trailing "/" — so the spawn tools match it back (`tar -t` prints "./x",
// `unzip -Z1` prints "x").
export type ArchiveEntryInfo = {
  name: string;
  isDir: boolean;
  size?: number;
  symlink?: boolean;
  // tar lanes only: a zip link stores its target as the member's CONTENT
  linkTarget?: string;
};

// --- zip-slip guard: an absolute, empty or ".."-escaping member name lands
// OUTSIDE the extraction root (the spawn tools write such members relative to
// the staging dir). fileops refuses an archive holding one before any tool
// runs; the js lane applies the same rule per entry. ---
export const isUnsafeEntryName = (name: string): boolean =>
  !name || name.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(name) || name.split("/").includes("..");

// why a member is refused (null = safe). A symlink is refused only when its
// target leaves the root: an internal link is legitimate, and the staging
// sweep still cuts the links a tool wrote outside it.
export const unsafeEntryReason = (e: ArchiveEntryInfo): string | null => {
  if (isUnsafeEntryName(e.name)) return `unsafe member path ${e.name}`;
  const t = e.linkTarget;
  if (e.symlink && t) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(e.name), t));
    if (path.posix.isAbsolute(t) || resolved === ".." || resolved.startsWith("../"))
      return `unsafe symlink ${e.name} -> ${t}`;
  }
  return null;
};

// tar: 512-byte headers, size at 124..135 (octal, null/space padded). pax
// extended headers (typeflags 'x'/'g') are skipped like `tar -t` skips them —
// counting them would overshoot both tar's listing and Bun.Archive.extract's
// return (the round-trip totals test pins the equality).
// one header at `off`: the single walk step behind the count AND the browser
// listing. "end" = the zero blocks (or the byte-aligned end of the container),
// "bad" = unparseable (short header/data, bad size). The listing keeps the
// entries completed before a bad step; the count treats any bad step as 0.
type TarStep =
  | { kind: "end" }
  | { kind: "bad" }
  | { kind: "entry"; info: ArchiveEntryInfo; dataOff: number; nextOff: number };

const tarStep = (bytes: Uint8Array, off: number): TarStep => {
  if (off === bytes.length) return { kind: "end" };
  if (off + 512 > bytes.length) return { kind: "bad" };
  let zero = true;
  for (let i = 0; i < 512; i++) {
    if (bytes[off + i] !== 0) {
      zero = false;
      break;
    }
  }
  if (zero) return { kind: "end" };
  // header-relative field reads: numeric fields are null/space padded, text
  // fields (name/prefix/linkname) are null-terminated only — a space is a
  // legal name byte, so stopping text at 0x20 truncates "my file.txt" to "my"
  const fieldNum = (start: number, len: number): string => {
    let end = off + start;
    const stop = off + start + len;
    while (end < stop && bytes[end] !== 0 && bytes[end] !== 0x20) end++;
    return Buffer.from(bytes.slice(off + start, end)).toString("latin1");
  };
  const fieldText = (start: number, len: number): string => {
    let end = off + start;
    const stop = off + start + len;
    while (end < stop && bytes[end] !== 0) end++;
    return Buffer.from(bytes.slice(off + start, end)).toString("latin1");
  };
  const size = parseInt(fieldNum(124, 12), 8);
  // base-256 (GNU >8GB) sizes can't occur on the fallback path (the fileops
  // size guard refuses long before) — treat as corrupt, not a lie
  if (!Number.isSafeInteger(size) || size < 0) return { kind: "bad" };
  const type = String.fromCharCode(bytes[off + 156] ?? 0);
  // ustar prefix (fields >100 chars): tar joins it like GNU/bsdtar do, so a
  // long member name is not listed as its first 100 bytes
  const raw = fieldText(0, 100);
  const prefix = fieldText(345, 155);
  const name = (prefix ? `${prefix}/${raw}` : raw).replace(/^\.\//, "");
  const nextOff = off + 512 + Math.ceil(size / 512) * 512;
  if (nextOff > bytes.length) return { kind: "bad" };
  return {
    kind: "entry",
    info: {
      name: type === "5" ? name.replace(/\/+$/, "") : name,
      isDir: type === "5" || name.endsWith("/"),
      size,
      symlink: type === "2",
      ...(type === "2" ? { linkTarget: fieldText(157, 100) } : {}),
    },
    dataOff: off + 512,
    nextOff,
  };
};

// pax extended-header payload: "<len> <key>=<value>\n" records, len counting
// the whole record. A malformed record ends the parse (the ustar fields stay
// the fallback); never throws.
const paxRecords = (bytes: Uint8Array, dataOff: number, size: number): Map<string, string> => {
  const out = new Map<string, string>();
  const end = Math.min(dataOff + size, bytes.length);
  for (let p = dataOff; p < end; ) {
    let sp = p;
    while (sp < end && bytes[sp] !== 0x20) sp++;
    const len = parseInt(Buffer.from(bytes.slice(p, sp)).toString("latin1"), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || p + len > end) break;
    // drop the trailing newline, keep "=" inside values (paths may hold one)
    const rec = Buffer.from(bytes.slice(sp + 1, p + len - 1)).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out.set(rec.slice(0, eq), rec.slice(eq + 1));
    p += len;
  }
  return out;
};

// one header walk behind the listing and the count. `bad` marks a failed step
// (short header/data, unparseable size); entries completed before it survive
// in `entries` — the listing keeps them, the count discards the whole walk.
const walkTarEntries = (bytes: Uint8Array, maxEntries?: number): { entries: ArchiveEntryInfo[]; bad: boolean } => {
  const entries: ArchiveEntryInfo[] = [];
  // pax 'x' records override the NEXT real entry: a tar can show a harmless
  // ustar name while the member really is "../../evil" (path=) or an escaping
  // link (linkpath=), so the pre-extract check must see the pax values too.
  // The raw ustar fields stay the fallback; 'g' records are still skipped.
  let paxPath: string | undefined;
  let paxLink: string | undefined;
  for (let off = 0; ; ) {
    // the preview's row cap: stop before parsing the tail, so an over-limit
    // container costs no more than one exactly at the limit
    if (maxEntries !== undefined && entries.length >= maxEntries) return { entries, bad: false };
    const s = tarStep(bytes, off);
    if (s.kind === "end") return { entries, bad: false };
    if (s.kind === "bad") return { entries, bad: true };
    const type = bytes[off + 156];
    if (type === 0x78) {
      const rec = paxRecords(bytes, s.dataOff, s.info.size ?? 0);
      if (rec.has("path")) paxPath = rec.get("path");
      if (rec.has("linkpath")) paxLink = rec.get("linkpath");
    } else if (type !== 0x67) {
      if (paxPath !== undefined) {
        const n = paxPath.replace(/^\.\//, "");
        s.info.isDir = s.info.isDir || n.endsWith("/");
        s.info.name = s.info.isDir ? n.replace(/\/+$/, "") : n;
      }
      if (paxLink !== undefined) s.info.linkTarget = paxLink;
      entries.push(s.info);
      paxPath = undefined;
      paxLink = undefined;
    }
    off = s.nextOff;
  }
};

// member list, or null on corruption with no complete entry parsed — mirrors
// the zip reader, so callers paint the generic card for a corrupt container
// instead of a blank (valid-but-empty) listing. A bad step AFTER complete
// entries keeps those entries, like `tar -t` printing up to the failure.
export const readTarEntries = (bytes: Uint8Array, maxEntries?: number): ArchiveEntryInfo[] | null => {
  const { entries, bad } = walkTarEntries(bytes, maxEntries);
  return bad && entries.length === 0 ? null : entries;
};

export const countTarEntries = (bytes: Uint8Array): number => {
  try {
    const { entries, bad } = walkTarEntries(bytes);
    return bad ? 0 : entries.length;
  } catch {
    return 0;
  }
};

// zip: entry count + central-directory offset from EOCD (searched in the
// last 64KB+22 for the comment), then a validating walk so a truncated
// download yields 0 instead of a plausible lie. Zip64 (0xFFFF counts)
// yields 0 — the op still proceeds, just with no total.
export const countZipEntries = (bytes: Uint8Array): number => readZipEntries(bytes)?.length ?? 0;

// member list from the same central directory (the js lane's browser source)
export const readZipEntryInfos = (bytes: Uint8Array, maxEntries?: number): ArchiveEntryInfo[] | null =>
  readZipEntries(bytes, maxEntries)?.map((e) => {
    const name = e.name.replace(/^\.\//, ""); // tar lane and spawn lanes strip it too
    return {
      name: e.dir ? name.replace(/\/+$/, "") : name,
      isDir: e.dir,
      size: e.size,
      symlink: e.symlink,
    };
  }) ?? null;

// basename + ext-aware "(copy)" naming: uniqueTarget would split "foo.tar.gz"
// as "foo.tar" + ".gz" and yield "foo.tar (copy).gz"
export const uniqueArchiveTarget = (dir: string, base: string, ext: string): string => {
  for (let i = 2; ; i++) {
    const cand = path.join(dir, i === 2 ? `${base} (copy)${ext}` : `${base} (copy ${i - 1})${ext}`);
    if (!pathOccupied(cand)) return cand;
  }
};

// deepest directory that contains every path; a single entry returns its
// parent, so the archive holds the entry itself rather than its contents
export const commonParent = (paths: string[]): string => {
  const firstPath = paths[0];
  if (firstPath === undefined) return "/";
  let p = path.dirname(firstPath);
  for (const q of paths.slice(1)) {
    while (p !== path.sep && q !== p && !q.startsWith(p + path.sep)) {
      const up = path.dirname(p);
      if (up === p) break;
      p = up;
    }
  }
  return p;
};

// drop blank lines (tar -t and -v both trail a newline); everything else is an
// entry name, which is all the progress counter needs. Strip only the trailing
// newline: leading/trailing spaces are part of a legal member name.
export const parseToolLine = (line: string): string | null => {
  const t = line.replace(/[\r\n]+$/, "");
  return t.trim() ? t : null;
};

// progress-line filter: tool banners/summaries must not advance the file-count
// bar (probed: a 12-file 7z run emits ~10 header/trailer lines — unfiltered,
// the bar pinned at 100% while files were still being added). Keyed on format,
// not binary: zip arrives via two lanes (Info-ZIP `adding:` lines, 7z `+ `
// lines) and both shapes are accepted. tar -v/-t emit members only, no headers.
export const isArchiveEntryLine = (fmt: ArchiveFormat, line: string): boolean => {
  const def = defOf(fmt);
  if (def.kind === "tar") return true;
  if (line.startsWith("+ ") || line.startsWith("- ")) return true; // 7z -bb1 members (a/x)
  if (def.kind === "zip") return /^\s*(adding|updating|creating|inflating|extracting):\s/.test(line);
  return false; // 7z banners, scan summaries, totals
};

// fire a line reader over a stream without pulling in readline: split on \n,
// flush the tail on close
export const makeLineCounter = (onLine: (line: string) => void) => {
  let buf = "";
  return {
    push: (chunk: string) => {
      buf += chunk;
      for (;;) {
        const i = buf.indexOf("\n");
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (parseToolLine(line)) onLine(line);
      }
    },
    flush: () => {
      if (parseToolLine(buf)) onLine(buf);
      buf = "";
    },
  };
};

// cap what we retain: archives can emit hundreds of MB of names, and the app
// targets low-memory machines. Progress/listing go through onLine, so only the
// (small) error-head needs to survive.
const MAX_CAPTURE = 256 * 1024;
const appendCapped = (cur: string, s: string): string =>
  cur.length >= MAX_CAPTURE ? cur : cur + s.slice(0, MAX_CAPTURE - cur.length);

// hung-tool backstop shared by the extract/compress ops (archive-ops) and
// every listing run below: generous for multi-GB archives, fatal only for a
// truly stuck child. On expiry the runner resolves code -1, which the
// listing wrappers degrade honestly (count 0, contents null).
export const ARCHIVE_TIMEOUT_MS = 15 * 60 * 1000;

export const runArchiveTool = (spec: ToolSpec, opts: ArchiveRunOpts = {}): Promise<ArchiveRunResult> =>
  new Promise((resolve) => {
    const spawnFn: SpawnFn = opts.spawn ?? spawnSafe;
    let stdout = "";
    let stderr = "";
    // raw mode: stdout is collected as bytes, capped at maxBytes (the head)
    const cap = opts.maxBytes !== undefined && opts.maxBytes > 0 ? opts.maxBytes : 0;
    const chunks: Buffer[] = [];
    let held = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      stdoutCounter.flush();
      stderrCounter.flush();
      resolve({ code, stdout, stderr, ...(cap ? { bytes: Buffer.concat(chunks) } : {}) });
    };
    const stdoutCounter = makeLineCounter((l) => opts.onLine?.(l));
    const stderrCounter = makeLineCounter((l) => opts.onLine?.(l));
    let child: ChildProcess;
    try {
      child = spawnFn(spec.tool, spec.args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] }, (err) => {
        stderr = appendCapped(stderr, err.message);
        finish(-1);
      });
    } catch (err) {
      stderr = appendCapped(stderr, errMessage(err));
      finish(-1);
      return;
    }
    opts.onChild?.(child);
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGCONT");
        } catch {}
        try {
          child.kill("SIGKILL");
        } catch {}
        stderr = appendCapped(stderr, `timed out after ${opts.timeoutMs}ms`);
        finish(-1);
      }, opts.timeoutMs);
    }
    child.stdout?.on("data", (c: Buffer | string) => {
      if (cap) {
        if (held >= cap) return; // head only: the tail is dropped
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        const take = Math.min(b.length, cap - held);
        chunks.push(b.subarray(0, take));
        held += take;
        return;
      }
      const s = typeof c === "string" ? c : c.toString();
      stdout = appendCapped(stdout, s);
      stdoutCounter.push(s);
    });
    child.stderr?.on("data", (c: Buffer | string) => {
      const s = typeof c === "string" ? c : c.toString();
      stderr = appendCapped(stderr, s);
      stderrCounter.push(s);
    });
    child.on("error", (err) => {
      stderr = appendCapped(stderr, err.message);
      finish(-1);
    });
    child.on("close", (code) => finish(code ?? -1));
  });

// entry count for the progress total (tar/tar.gz must decompress once here;
// zip reads just its central directory). Counted via onLine so the retained
// stdout capture can stay capped. Any non-fatal exit -> 0, caller proceeds.
export const listArchiveEntries = async (
  fmt: ArchiveFormat,
  file: string,
  run: ArchiveRun = runArchiveTool,
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): Promise<number> => {
  let n = 0;
  const res = await run(
    { tool: listTool(fmt, which, platform), args: listArgs(fmt, file, which, platform) },
    { onLine: () => n++, timeoutMs: ARCHIVE_TIMEOUT_MS },
  );
  if (res.code !== 0 && res.code !== 1) return 0;
  return n;
};

// the in-process fallback engine lives in ./archive-js; its memory ceiling
// stays re-exported here because it is part of this module's public surface
export { JS_ARCHIVE_MEMORY_LIMIT };

// tool-aware entry count: native listing when tools exist, header walks when
// on the js lane. Never throws (missing/unreadable file -> 0).
export const countArchiveEntries = async (
  fmt: ArchiveFormat,
  file: string,
  run: ArchiveRun = runArchiveTool,
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): Promise<number> => {
  if (selectArchiveLane(fmt, "extract", which, platform) !== "js")
    return listArchiveEntries(fmt, file, run, which, platform);
  try {
    // stat first: a total must never OOM the renderer to compute itself
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > JS_ARCHIVE_MEMORY_LIMIT) return 0;
    const bytes = await Bun.file(file).bytes();
    if (fmt === "zip") return countZipEntries(bytes);
    const raw = fmt === "tar" ? bytes : Bun.gunzipSync(bytes);
    return countTarEntries(raw);
  } catch {
    return 0;
  }
};

// spawn when tools exist, js fallback for tar/tar.gz/zip, refusal otherwise.
// `run`/`which` are injectable so tests never shell out; fileops passes its
// ctx seam + archiveWhich through.
export const runArchiveTask: ArchiveTaskRun = async (task, opts = {}) => {
  const which = opts.which ?? Bun.which;
  const platform = opts.platform ?? process.platform;
  const lane = selectArchiveLane(task.fmt, task.op === "extract" ? "extract" : "create", which, platform);
  if (lane === "spawn") {
    const spec =
      task.op === "extract"
        ? extractPlan(task.fmt, task.file, task.destDir, which, platform)
        : compressPlan(task.fmt, task.outFile, task.names, task.parent, which, platform);
    // count entry lines only — the raw tool log carries banners/summaries that
    // would otherwise advance the file-count bar (isArchiveEntryLine)
    const inner = opts.onLine;
    const onLine = inner
      ? (line: string): void => {
          if (isArchiveEntryLine(task.fmt, line)) inner(line);
        }
      : undefined;
    const run = opts.run ?? runArchiveTool;
    const res = await run(spec, { ...opts, onLine });
    // the stdbuf shim is only a buffering wrapper: if its own spawn fails
    // (removed/broken stdbuf after the which probe — surfaces as code -1),
    // retry once unwrapped instead of failing a compress plain `zip` would
    // have completed. Never retries a cancelled op (✕ kills the child, which
    // also surfaces as code -1).
    if (spec.tool === "stdbuf" && res.code === -1 && !opts.isCancelled?.()) {
      const tool = spec.args[2];
      if (tool) return run({ tool, args: spec.args.slice(3) }, { ...opts, onLine });
    }
    return res;
  }
  if (lane === "js") return runJsArchive(task, opts);
  // no native tool AND no js fallback: name the missing binary. A .tar.xz on a
  // box without xz used to route through jsTarExtract and die with an opaque
  // Bun error; here it says "install xz" instead.
  const need = installHint(defOf(task.fmt));
  return {
    code: 127,
    stdout: "",
    stderr: `cannot handle .${task.fmt} archives (missing ${need}; no js fallback for this format)`,
  };
};

// --- Archive browsing: list a container's members and read ONE member's bytes
// (the folder view in the grid and the preview pane's reader). Listing is
// best-effort: null when the lane cannot list (darwin's ditto fallback has no
// list mode, a corrupt container) so the caller keeps plain-file behavior
// instead of showing a wrong empty folder. ---

// one listing line -> member, null = skip. `tar -t` and `unzip -Z1` print bare
// names; `7z l -ba` prints "<date> <time> <attr> <size> <packed> <name>".
export const parseListingLine = (fmt: ArchiveFormat, line: string): ArchiveEntryInfo | null => {
  const kind = defOf(fmt).kind;
  if (kind !== "tar") {
    const m = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+(\S+)\s+(\d+)\s+\d+\s+(.+)$/.exec(line.trim());
    if (m) {
      const attrs = m[1] ?? "";
      const raw = (m[3] ?? "").replace(/^\.\//, "");
      const isDir = attrs.startsWith("D") || raw.endsWith("/");
      const name = isDir ? raw.replace(/\/+$/, "") : raw;
      // attrs carry no trustworthy link flag across 7z versions — a link is
      // only refused when the tar lanes hand us its target (unsafeEntryReason)
      return name ? { name, isDir, size: Number(m[2]) } : null;
    }
    if (kind === "7z") return null; // an option banner or a summary line
  }
  return nameEntryLine(line);
};

const nameEntryLine = (line: string): ArchiveEntryInfo | null => {
  // only the line terminator is stripped: leading/trailing spaces are part of
  // a legal member name and must survive a container round-trip
  const t = line.replace(/[\r\n]+$/, "").replace(/^\.\//, "");
  if (!t.trim()) return null;
  const isDir = t.endsWith("/");
  const name = isDir ? t.replace(/\/+$/, "") : t;
  return name ? { name, isDir } : null;
};

// member list: tool listing when tools exist, in-process header walk on the js
// lane. Never throws (missing/unreadable file -> null).
export const listArchiveContents = async (
  fmt: ArchiveFormat,
  file: string,
  run: ArchiveRun = runArchiveTool,
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): Promise<ArchiveEntryInfo[] | null> => {
  if (selectArchiveLane(fmt, "extract", which, platform) === "js") return listJsContents(fmt, file);
  const tool = listTool(fmt, which, platform);
  // ditto extracts but cannot list: no folder view (honest null, same as its
  // 0 count). Every other tool string lists: tar, unzip, or a 7-Zip alias
  // (7z/7za/7zr/7zz) whose argv listArgs already builds.
  if (tool === "ditto") return null;
  const out: ArchiveEntryInfo[] = [];
  const res = await run(
    { tool, args: listArgs(fmt, file, which, platform) },
    {
      onLine: (line) => {
        const e = parseListingLine(fmt, line);
        if (e) out.push(e);
      },
      timeoutMs: ARCHIVE_TIMEOUT_MS,
    },
  );
  if (res.code !== 0 && res.code !== 1) return null;
  return out;
};

const listJsContents = async (fmt: ArchiveFormat, file: string): Promise<ArchiveEntryInfo[] | null> => {
  try {
    // same guard as every other js lane: never load a container that could OOM
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > JS_ARCHIVE_MEMORY_LIMIT) return null;
    const bytes = await Bun.file(file).bytes();
    if (fmt === "zip") return readZipEntryInfos(bytes);
    return readTarEntries(fmt === "tar" ? bytes : Bun.gunzipSync(bytes));
  } catch {
    return null;
  }
};

// the first unsafe member of an archive (null = safe OR unlistable). Unlistable
// archives pass: the lanes that cannot list cannot be refused honestly either,
// and the staging snapshot sweep stays the backstop there.
export const firstUnsafeMember = async (
  fmt: ArchiveFormat,
  file: string,
  run: ArchiveRun = runArchiveTool,
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): Promise<string | null> => {
  const list = await listArchiveContents(fmt, file, run, which, platform);
  if (!list) return null;
  for (const e of list) {
    const why = unsafeEntryReason(e);
    if (why) return why;
  }
  return null;
};

// preview read cap: the head of an oversized member is enough for a preview
// (the spawn lanes stream it, the js lanes hold the container in RAM anyway)
export const ENTRY_READ_MAX_BYTES = 1024 * 1024;

// the argv that streams ONE member to stdout
export const entryReadPlan = (
  fmt: ArchiveFormat,
  file: string,
  name: string,
  which: WhichFn = Bun.which,
  platform: string = process.platform,
): ToolSpec => {
  const def = defOf(fmt);
  // `--`: a member named "-v" would otherwise be parsed as an option (probed:
  // both bsdtar and Info-ZIP unzip honor it, and both match the normalized name)
  if (def.kind === "tar") return { tool: "tar", args: ["-x", "-O", "-f", file, "--", name] };
  if (def.kind === "7z") return { tool: sevenZipArgv(which), args: ["x", "-so", "-y", file, "--", name] };
  return zipExtractTool(which, platform) === "unzip"
    ? { tool: "unzip", args: ["-p", "--", file, name] }
    : { tool: sevenZipArgv(which), args: ["x", "-so", "-y", file, "--", name] };
};

// ONE member's bytes, for the preview pane. null = unreadable (no listing tool
// for the format, member missing, traversal name refused). The caller reads an
// archive member, never an fs path, so the name is validated first.
export const readArchiveEntry = async (
  fmt: ArchiveFormat,
  file: string,
  name: string,
  opts: { run?: ArchiveRun; which?: WhichFn; platform?: string; maxBytes?: number } = {},
): Promise<Uint8Array | null> => {
  if (isUnsafeEntryName(name)) return null;
  const which = opts.which ?? Bun.which;
  const platform = opts.platform ?? process.platform;
  const maxBytes = opts.maxBytes ?? ENTRY_READ_MAX_BYTES;
  if (selectArchiveLane(fmt, "extract", which, platform) === "js") return readJsEntry(fmt, file, name, maxBytes);
  const run = opts.run ?? runArchiveTool;
  // same hung-tool backstop as the listing runs: a wedged tar/unzip/7z on a
  // dead mount would otherwise hang this preview promise (and its child)
  // forever, and each focus move spawns another. Expiry resolves code -1,
  // which already degrades to null below.
  const res = await run(entryReadPlan(fmt, file, name, which, platform), { maxBytes, timeoutMs: ARCHIVE_TIMEOUT_MS });
  return res.code === 0 && res.bytes ? res.bytes : null;
};

const readJsEntry = async (
  fmt: ArchiveFormat,
  file: string,
  name: string,
  maxBytes: number,
): Promise<Uint8Array | null> => {
  try {
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > JS_ARCHIVE_MEMORY_LIMIT) return null;
    const raw = await Bun.file(file).bytes();
    if (fmt === "zip") {
      const { unzipSync } = await import("fflate");
      // filter, not a full inflate: only the requested member is decoded.
      // The listing strips a leading "./" (readZipEntryInfos), so the filter
      // compares normalized names while the lookup keeps the RAW key.
      let key: string | null = null;
      const one = unzipSync(raw, {
        filter: (f) => {
          if (f.name.replace(/^\.\//, "") !== name) return false;
          key = f.name;
          return true;
        },
      });
      const data = key === null ? undefined : one[key];
      return data ? data.slice(0, maxBytes) : null;
    }
    const tar = fmt === "tar" ? raw : Bun.gunzipSync(raw);
    // pax 'x' path overrides, same rule as walkTarEntries: the listing shows
    // the pax name, so the preview must match it too
    let paxPath: string | undefined;
    for (let off = 0; ; ) {
      const s = tarStep(tar, off);
      if (s.kind !== "entry") return null;
      const type = tar[off + 156];
      if (type === 0x78) {
        paxPath = paxRecords(tar, s.dataOff, s.info.size ?? 0).get("path") ?? paxPath;
      } else if (type !== 0x67) {
        const n = paxPath === undefined ? s.info.name : paxPath.replace(/^\.\//, "");
        if (n === name && !s.info.isDir) return tar.slice(s.dataOff, s.dataOff + Math.min(s.info.size ?? 0, maxBytes));
        paxPath = undefined;
      }
      off = s.nextOff;
    }
  } catch {
    return null;
  }
};
