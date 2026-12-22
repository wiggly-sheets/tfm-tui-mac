// --- Shared archive engine types (leaf): the contract between ./archive
// (detection, spawn lanes, public surface) and ./archive-js (the in-process
// fallback lanes). Both sides import from here, so neither imports the other
// for a type and the module graph stays acyclic. ./archive re-exports every
// name it used to export, so existing importers are unchanged. ---
import type { ChildProcess, SpawnOptions } from "node:child_process";

export type ArchiveFormat =
  | "tar"
  | "tar.gz"
  | "tar.bz2"
  | "tar.xz"
  | "tar.lzma"
  | "tar.zst"
  | "tar.lz4"
  | "tar.br"
  | "tar.lz"
  | "tar.lzo"
  | "tar.Z"
  | "zip"
  | "7z"
  | "rar";
// formats we can create (a subset: rar is read-only — 7z can extract it but
// cannot create it)
export type CompressionFormat = Exclude<ArchiveFormat, "rar">;
export type ToolSpec = { tool: string; args: string[] };
// `bytes` is set only for a raw run (opts.maxBytes): one member's content
// streamed out of the container for the preview pane (text capture would
// corrupt binary and cap it at 256KB).
export type ArchiveRunResult = { code: number; stdout: string; stderr: string; bytes?: Uint8Array };
export type ArchiveRunOpts = {
  cwd?: string;
  // every line of stdout AND stderr, for progress (both pipes are streamed;
  // tar -v and unzip write entry names to stdout, 7z -bso2 to stderr)
  onLine?: (line: string) => void;
  // the live child, so the caller can register cancel (SIGTERM) / pause
  // (SIGSTOP/SIGCONT)
  onChild?: (child: ChildProcess) => void;
  spawn?: SpawnFn;
  // cooperative control for the in-process (js) lanes, which have no child
  // to signal: polled between entries, so ✕/pause behave like the spawn path
  isCancelled?: () => boolean;
  pauseGate?: () => Promise<void>;
  // fidelity report from the tar-family js create (its input is content-only,
  // so exec bits/symlinks are dropped): fired once on success with what the
  // walk saw, so fileops can warn without a second walk. The zip lane
  // preserves both and never fires it.
  // hung-tool backstop: a child that never exits wedges the serial op queue
  // (quit/restart refuse while busy, and ✕ needs an armed toast). Armed tools
  // pass a generous budget; expiry SIGKILLs (SIGCONT first — a paused child
  // ignores SIGKILL until resumed) and resolves code -1 like any spawn failure.
  timeoutMs?: number;
  onLoss?: (loss: { exec: number; links: number }) => void;
  // raw stdout mode: collect BYTES (up to this many, the head of the stream)
  // instead of decoded text, and resolve them as `bytes` — one archive member
  // for the preview reader. The child is not killed at the cap: the tail is
  // simply dropped (a preview shows the head anyway).
  maxBytes?: number;
};
export type ArchiveRun = (spec: ToolSpec, opts?: ArchiveRunOpts) => Promise<ArchiveRunResult>;
export type SpawnFn = (cmd: string, args: string[], opts: SpawnOptions, onFail: (err: Error) => void) => ChildProcess;
export type WhichFn = (bin: string) => string | null;

export type ArchiveTask =
  | { op: "extract"; fmt: ArchiveFormat; file: string; destDir: string }
  | { op: "compress"; fmt: CompressionFormat; outFile: string; names: string[]; parent: string };
export type ArchiveTaskRun = (
  task: ArchiveTask,
  opts?: ArchiveRunOpts & { run?: ArchiveRun; which?: WhichFn; platform?: string },
) => Promise<ArchiveRunResult>;
