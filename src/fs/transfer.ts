import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, type ReadStream, type Stats } from "node:fs";
import { pipeline } from "node:stream/promises";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readlink,
  readdir,
  rename,
  rm,
  rmdir,
  symlink,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import {
  errCode,
  claimTmp,
  fileIdMatches,
  fileIdOf,
  fsyncPath,
  enqueueXattr,
  preserveXattrs,
  preserveXattrsShallow,
  type FileId,
} from "./fsutil";
import { swallow } from "../app/log";

// --- Copy engine: tree walking, pre-scan and streamed file copy with
// pause/cancel/progress. UI-agnostic: callers inject a TransferSink wired to
// their own progress state, so this module imports neither state nor renderer.
// Symlinks are recreated as links (never streamed through), lstat everywhere
// so cycles can't loop.
//
// Durability: every file streams to a sibling tmp file (`<dest>.tfm-part-*`)
// in the SAME directory, then fsync + chmod/utimes (preserve mode/mtime) +
// exclusive hardlink landing + parent dir fsync. A crash can leave a
// `.tfm-part-*` orphan but never a half-visible dest. Directories stage the
// whole tree and claim the destination before renaming it into place. ---

export type TransferSink = {
  // gate between files AND before each entry: waits while paused, throws
  // Error("cancelled") when the transfer was cancelled
  checkpoint: () => Promise<void>;
  // mid-stream queries: the data handler pauses/destroys the live stream
  paused: () => boolean;
  cancelled: () => boolean;
  addBytes: (n: number) => void;
  fileDone: () => void;
  // mid-stream cancel path: the toast's cancel button destroys the current
  // stream, so the sink owns the "which stream is live" bookkeeping
  setStream: (rs: ReadStream) => void;
  clearStream: (rs: ReadStream) => void;
  repaint: (full?: boolean) => void;
};

// typed error so callers can branch without matching the message text; the
// message stays byte-identical to the plain-Error form ('already exists: <name>').
export class AlreadyExistsError extends Error {
  constructor(name: string) {
    super(`already exists: ${name}`);
    this.name = "AlreadyExistsError";
  }
}

// factory used by the wiring to build a sink over the progress state it owns
// (keeps fs/ free of a ui/ import — the state is structurally ProgressState).
export type TransferSinkState = {
  paused: boolean;
  cancelled: boolean;
  bytes: number;
  doneFiles: number;
  currentRs: ReadStream | null;
};
export const makeTransferSink = (
  prog: TransferSinkState,
  ctx: { pauseGate: () => Promise<void>; paintProgress: (full?: boolean) => void },
): TransferSink => ({
  checkpoint: async () => {
    await ctx.pauseGate();
    if (prog.cancelled) throw new Error("cancelled");
  },
  paused: () => prog.paused,
  cancelled: () => prog.cancelled,
  addBytes: (n) => {
    prog.bytes += n;
  },
  fileDone: () => {
    prog.doneFiles++;
  },
  setStream: (rs) => {
    prog.currentRs = rs;
  },
  clearStream: (rs) => {
    if (prog.currentRs === rs) prog.currentRs = null;
  },
  repaint: (full) => ctx.paintProgress(full),
});

// onTick (optional) fires every SCAN_TICK_FILES found files — nautilus updates
// its "Preparing…" counter at the same rate so a huge-source scan never looks
// dead. Callback is sync-only; callers must not await inside it.
const SCAN_TICK_FILES = 100;
export const scanTree = async (
  root: string,
  onTick?: (files: number) => void,
): Promise<{ files: number; bytes: number }> => {
  let files = 0,
    bytes = 0;
  const stack = [root];
  while (stack.length) {
    const d = stack.pop() as string;
    // lstat: a symlink counts once by its own size and is never followed
    // (following it would loop forever on cycles and duplicate target trees).
    // NOTE: no inode dedupe here on purpose — a copy writes each hardlinked
    // name out separately (2x bytes land), unlike the status/props on-disk
    // totals which count the shared body once. Unify them and progress lies.
    let st: Stats;
    try {
      st = await lstat(d);
    } catch {
      continue;
    }
    if (!st.isDirectory()) {
      files++;
      bytes += st.size ?? 0;
      if (onTick && files % SCAN_TICK_FILES === 0) onTick(files);
      continue;
    }
    let kids: string[];
    try {
      kids = await readdir(d);
    } catch {
      continue;
    }
    for (const k of kids) stack.push(path.join(d, k));
  }
  return { files, bytes };
};

const fsyncParentDir = (p: string): Promise<void> =>
  // best-effort: tmpfs / permissions may not allow dir fsync — the file
  // fsync + exclusive landing already closed the half-copy window
  fsyncPath(path.dirname(p)).catch(() => {});

// FIFOs/device nodes have no copyable byte stream. A FIFO is recreated with
// mkfifo (the only portable way from Bun); false means the tool is missing or
// the name is taken, which the caller reports as a per-file failure.
const makeFifo = (dest: string, mode: number): boolean => {
  try {
    const r = spawnSync("mkfifo", ["-m", (mode & 0o7777).toString(8), dest], { stdio: "ignore" });
    return r.status === 0;
  } catch {
    return false;
  }
};

export const landCopiedFile = async (
  tmp: string,
  dest: string,
  doLink: (src: string, target: string) => Promise<void> = link,
  afterClaim?: () => void,
  // threaded into the no-hardlink fallback below: without a sink the
  // streamed re-copy is unpausable/uncancellable until done (and a
  // mid-file cancel could still record success). Absent = no gating.
  sink?: TransferSink,
): Promise<FileId | null> => {
  try {
    await doLink(tmp, dest);
    return fileIdOf(tmp);
  } catch (err) {
    if (errCode(err) === "EEXIST") throw new AlreadyExistsError(path.basename(dest));
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"].includes(errCode(err) ?? "")) throw err;
    const meta = await lstat(tmp);
    const out = await open(dest, "wx", meta.mode & 0o7777).catch((openErr: unknown) => {
      if (errCode(openErr) === "EEXIST") throw new AlreadyExistsError(path.basename(dest));
      throw openErr;
    });
    const st = await out.stat().catch(async (statErr: unknown) => {
      await out.close().catch(() => {});
      throw statErr;
    });
    const id: FileId =
      st.birthtimeMs > 0 ? { dev: st.dev, ino: st.ino, born: st.birthtimeMs } : { dev: st.dev, ino: st.ino };
    try {
      afterClaim?.();
      for await (const chunk of createReadStream(tmp)) {
        // checkpoint between chunks: waits while paused, throws
        // Error("cancelled") when cancelled — the catch below then removes
        // the partial dest instead of landing a success the user cancelled
        await sink?.checkpoint();
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await out.write(chunk, offset, chunk.length - offset);
          if (bytesWritten === 0) throw new Error("copy made no progress");
          offset += bytesWritten;
        }
      }
      await out.chmod(meta.mode & 0o7777).catch(() => {});
      await out.utimes(meta.atime, meta.mtime).catch(() => {});
      await out.sync();
      return id;
    } catch (copyErr) {
      await out.close().catch(() => {});
      if (fileIdMatches(id, dest))
        await rm(dest, { force: true }).catch((cleanup) => swallow("transfer fallback cleanup", cleanup));
      throw copyErr;
    } finally {
      await out.close().catch(() => {});
    }
  }
};

export const copyFileProgress = async (src: string, dest: string, sink: TransferSink): Promise<FileId | null> => {
  // claim the tmp BEFORE stat/stream setup: a shared .tfm-part-* name would
  // interleave two copies' bytes (EEXIST retry inside claimTmp)
  const tmp = await claimTmp(dest);
  // stat first for mode/mtime preservation (lstat: copy the link target's meta
  // only when src is a regular file — symlinks never reach here)
  let srcStat: Stats;
  try {
    srcStat = await lstat(src);
  } catch (err) {
    // the just-claimed tmp is ours and empty — remove it before rejecting or
    // it orphans (nothing streams into it)
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  await mkdir(path.dirname(dest), { recursive: true });
  const rs = createReadStream(src);
  const ws = createWriteStream(tmp, { mode: 0o600 });
  sink.setStream(rs);
  let cleared = false;
  const clear = (): void => {
    if (cleared) return;
    cleared = true;
    sink.clearStream(rs);
  };
  const cleanupTmp = async (): Promise<void> => {
    try {
      await rm(tmp, { force: true });
    } catch (err) {
      // a part file that survives cleanup is real disk garbage (the
      // .tfm-part sweep only catches it on the next transfer)
      swallow("transfer part-file cleanup", err);
    }
  };
  // typed chunks: node read streams emit Buffer (never string here)
  rs.on("data", (chunk: Buffer) => {
    sink.addBytes(chunk.length);
    if (sink.paused()) {
      try {
        rs.pause();
      } catch {}
    }
    if (sink.cancelled()) {
      try {
        rs.destroy(new Error("cancelled"));
      } catch {}
    }
    sink.repaint();
  });
  try {
    await pipeline(rs, ws);
  } catch (err) {
    clear();
    // destroy the write stream too: it was left open while the tmp/dest
    // cleanup unlinked the partial file — the fd and its allocated blocks
    // lingered until a GC finalizer bun may never run
    try {
      ws.destroy();
    } catch {}
    await cleanupTmp();
    throw err;
  }
  clear();
  // durability + fidelity: fsync content, restore mode/mtime, then claim the
  // destination without replacing an occupant
  try {
    await fsyncPath(tmp, "r+");
    try {
      await chmod(tmp, srcStat.mode & 0o7777);
    } catch {}
    try {
      await utimes(tmp, srcStat.atime, srcStat.mtime);
    } catch {}
    const id = await landCopiedFile(tmp, dest, link, undefined, sink);
    // Finder metadata lives in xattrs a byte-stream copy drops (macOS only,
    // best-effort — never rejects). Enqueued on a serialized background lane
    // so per-file progress never waits on the xattr spawn; awaitXattrQueue()
    // drains it.
    enqueueXattr(() => preserveXattrs(src, dest));
    await cleanupTmp();
    await fsyncParentDir(dest);
    return id;
  } catch (err) {
    await cleanupTmp();
    throw err;
  }
};

export const copyTreeProgress = async (src: string, dest: string, sink: TransferSink): Promise<FileId | null> => {
  const st = await lstat(src);
  if (st.isSymbolicLink()) {
    // recreate the link itself — never stream through to the target's contents
    await sink.checkpoint();
    await mkdir(path.dirname(dest), { recursive: true });
    const target = await readlink(src);
    try {
      await symlink(target, dest);
    } catch (err: unknown) {
      // a raced occupant (conflict resolved, then a concurrent create landed)
      // must fail loudly like the file branches — swallowing EEXIST keeps the
      // old link and reports a copy that never happened
      if (errCode(err) === "EEXIST") throw new AlreadyExistsError(path.basename(dest));
      throw err;
    }
    // a symlink has no children to walk — its own attrs are all there is
    enqueueXattr(() => preserveXattrsShallow(src, dest));
    sink.fileDone();
    sink.repaint(true);
    return fileIdOf(dest);
  }
  if (st.isDirectory()) {
    await mkdir(path.dirname(dest), { recursive: true });
    const tmp = await claimTmp(dest, true);
    try {
      for (const k of await readdir(src)) {
        await sink.checkpoint();
        await copyTreeProgress(path.join(src, k), path.join(tmp, k), sink);
      }
      try {
        await chmod(tmp, st.mode & 0o7777);
        await utimes(tmp, st.atime, st.mtime);
      } catch {}
      const tmpId = fileIdOf(tmp);
      await mkdir(dest);
      const claimId = fileIdOf(dest);
      try {
        await rename(tmp, dest);
      } catch (err) {
        if (claimId && fileIdMatches(claimId, dest)) await rmdir(dest).catch(() => {});
        throw err;
      }
      await fsyncParentDir(dest);
      // the directory's OWN xattrs (Finder tags on a folder) — children are
      // enqueued by their own branches, so a shallow copy here, not a walk
      enqueueXattr(() => preserveXattrsShallow(src, dest));
      return tmpId;
    } catch (err) {
      await rm(tmp, { recursive: true, force: true }).catch((cleanup) => swallow("transfer stage cleanup", cleanup));
      if (errCode(err) === "EEXIST") throw new AlreadyExistsError(path.basename(dest));
      throw err;
    }
  } else if (!st.isFile()) {
    // FIFOs, sockets and device nodes have no copyable byte stream. Opening a
    // FIFO for read blocks until a writer appears, so createReadStream would
    // wedge the shared op queue forever (cancel cannot interrupt the open).
    // Recreate a FIFO when mkfifo is available; anything else is a per-file
    // failure, never a silent skip.
    await sink.checkpoint();
    await mkdir(path.dirname(dest), { recursive: true });
    if (st.isFIFO() && makeFifo(dest, st.mode)) {
      sink.fileDone();
      sink.repaint(true);
      return fileIdOf(dest);
    }
    throw new Error(`cannot copy special file: ${path.basename(src)}`);
  } else {
    await sink.checkpoint();
    await mkdir(path.dirname(dest), { recursive: true });
    const id = await copyFileProgress(src, dest, sink);
    sink.fileDone();
    sink.repaint(true);
    return id;
  }
};

// Recursive delete with per-entry checkpoints (pause/cancel) and progress
// accounting. Same lstat semantics as scanTree: symlinks are unlinked, never
// followed into their target; only files/links count toward files/bytes,
// directories are checkpointed but not counted. Throws Error("cancelled")
// from the sink's checkpoint (or the real rm error) — the caller decides
// whether that ends a batch, exactly like copyTreeProgress. ---
export const rmTreeProgress = async (root: string, sink: TransferSink): Promise<void> => {
  const st = await lstat(root);
  if (st.isDirectory()) {
    for (const k of await readdir(root)) {
      await sink.checkpoint();
      await rmTreeProgress(path.join(root, k), sink);
    }
    await sink.checkpoint();
    await rmdir(root);
    return;
  }
  await sink.checkpoint();
  await rm(root, { force: true });
  sink.addBytes(st.size ?? 0);
  sink.fileDone();
  sink.repaint(true);
};
