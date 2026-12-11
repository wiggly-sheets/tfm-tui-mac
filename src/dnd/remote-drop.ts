// --- Remote drop staging (OSC 72, X=1 cross-machine payloads): the temp dir,
// the staged tree, the name/symlink guards and the byte cap, behind a
// dependency-injected seam. The drag protocol that drives it — chunk
// reassembly, fetch requests, wire frames — lives in ./remote-fetch; this module only
// stages what it is handed, so the temp-dir lifecycle is readable on its own.

import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { splitStemExt } from "../fs/fsutil";

// disk-staging cap (the /tmp tmpfs is small — a runaway terminal must not fill
// it); the timeout bounds wall-clock, this bounds bytes
export const REMOTE_DROP_MAX_BYTES = 512 * 1024 * 1024;
export const DROP_TOO_LARGE = "drop too large";

// staged bytes + in-flight (reassembled, not yet staged) bytes must stay under
// the cap — the ONE check the staging writer and the chunk reassembler share
export const exceedsMaxBytes = (stagedBytes: number, pendingBytes: number, maxBytes: number): boolean =>
  stagedBytes + pendingBytes > maxBytes;

export type RemoteStagingDeps = {
  // per-drop cap; absent = REMOTE_DROP_MAX_BYTES (injectable so tests don't
  // fill up the production value)
  maxBytes?(): number | undefined;
  // fetch one dir child (protocol side: request frame + response matching)
  fetchChild(handle: number, num: number, dest: string): Promise<void>;
  // tell the terminal a served dir handle can be released
  releaseDir(handle: number): void;
};

export type RemoteStaging = {
  // the staging root every staged path lives under
  readonly dir: string;
  readonly stagedBytes: number;
  // cap check for reassembled-but-not-yet-staged bytes
  fitsPending(pendingBytes: number): boolean;
  // write one fetched entry: file bytes, a symlink target or a dir listing
  // (recursing into its children through deps.fetchChild)
  stage(data: Buffer, X: number, dest: string): Promise<void>;
  // remove the temp dir; idempotent (the abort path and the caller's cleanup
  // both reach for it)
  dispose(): void;
};

// entry names come from a remote machine — never let them escape staging
export const safeEntryName = (raw: string): string | null => {
  const name = path.basename(raw);
  if (!name || name === "." || name === ".." || name.includes("\0")) return null;
  return name;
};

// same-named entries from different remote dirs (or dup names in one listing)
// must not share a staged path — the second fetch would overwrite the first's
// bytes. Nautilus dialect via splitStemExt (base free → base, else " (copy)"),
// but lstat-based: a staged DANGLING symlink (the common case — remote targets)
// still occupies its name, and existsSync/statSync follow links and would
// report it free.
export const dedupeStagedName = (dir: string, base: string): string => {
  const occupied = (p: string): boolean => {
    try {
      lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  if (!occupied(path.join(dir, base))) return path.join(dir, base);
  const { stem, ext } = splitStemExt(base);
  for (let i = 2; ; i++) {
    const next = path.join(dir, i === 2 ? `${stem} (copy)${ext}` : `${stem} (copy ${i - 1})${ext}`);
    if (!occupied(next)) return next;
  }
};

// a symlink's target is attacker-controlled bytes — an absolute target or a
// ../ escapes the staging dir and lands in cwd via runTransfer. Reject
// anything that isn't a relative path inside stagingDir.
const safeSymlinkTarget = (target: string, stagingDir: string, dest: string): boolean => {
  if (!target || target.includes("\0")) return false;
  if (path.isAbsolute(target)) return false;
  // the target resolves against the LINK's own directory, not the staging
  // root — ../shared/file from staging/sub/link lands inside staging, while
  // the same target from the root escapes it. Segment check is exact:
  // only a whole ".." segment escapes, "..notes" is a plain in-root name.
  const resolved = path.resolve(path.dirname(dest), target);
  const rel = path.relative(stagingDir, resolved);
  return !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
};

export const createRemoteStaging = (deps: RemoteStagingDeps): RemoteStaging => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-remote-"));
  const cap = (): number => deps.maxBytes?.() ?? REMOTE_DROP_MAX_BYTES;
  let stagedBytes = 0;
  let disposed = false;

  const stage = async (data: Buffer, X: number, dest: string): Promise<void> => {
    if (exceedsMaxBytes(stagedBytes, data.length, cap())) throw new Error(DROP_TOO_LARGE);
    stagedBytes += data.length;
    if (X === 1) {
      const target = data.toString("utf8");
      if (!safeSymlinkTarget(target, dir, dest)) throw new Error(`bad symlink target ${JSON.stringify(target)}`);
      symlinkSync(target, dest);
      return;
    }
    if (X !== 0) {
      // directory: NUL-separated child names, fetched sequentially and
      // released once the whole subtree is staged (breadth-first per spec
      // costs concurrent handles; sequential holds one chain at a time)
      const names = data.toString("utf8").split("\0").filter(Boolean);
      mkdirSync(dest, { recursive: true });
      for (let n = 0; n < names.length; n++) {
        const raw = names[n] ?? "";
        const name = safeEntryName(raw);
        if (!name || raw.includes("/")) throw new Error(`bad entry name ${JSON.stringify(raw)}`);
        await deps.fetchChild(X, n + 1, dedupeStagedName(dest, name));
      }
      deps.releaseDir(X);
      return;
    }
    writeFileSync(dest, data);
  };

  return {
    dir,
    get stagedBytes() {
      return stagedBytes;
    },
    fitsPending: (pendingBytes) => !exceedsMaxBytes(stagedBytes, pendingBytes, cap()),
    stage,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
};
