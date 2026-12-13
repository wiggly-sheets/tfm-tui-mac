import type { Stats } from "node:fs";
import { chmodSync, mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import path from "node:path";
import { errMessage } from "../lib/uiutil";
import type { ArchiveRunOpts, ArchiveRunResult, ArchiveTask } from "./archive-types";

// --- in-process fallback engine: tar/tar.gz via Bun.Archive, zip via fflate.
// Used when selectArchiveLane says "js" (no native tools). Same
// ArchiveRunResult contract as the spawn path — and the same never-throws
// rule (a throw would escape fileops' fire-and-forget `void` into the crash
// handler): every failure resolves { code: 2, stderr }. Cancellation is
// cooperative via opts.isCancelled/pauseGate (no child to signal), and
// opts.timeoutMs becomes a between-entries deadline (see the stop helpers
// below); on cancel the op resolves code 0 unwritten and fileops'
// prog.cancelled check owns
// the outcome, exactly like the spawn path. ---

// everything here holds the archive (and its decompressed form) in RAM, so
// refuse past this instead of OOM-crashing the renderer. The spawn path
// streams and has no such ceiling — the refusal names the missing tool.
export const JS_ARCHIVE_MEMORY_LIMIT = 512 * 1024 * 1024;

// central-directory entries with their unix metadata (local headers don't
// carry it). Null on any corruption — callers treat it like a 0 count.
type ZipEntry = { name: string; dir: boolean; symlink: boolean; mode: number; size: number };
export const readZipEntries = (bytes: Uint8Array, maxEntries?: number): ZipEntry[] | null => {
  try {
    if (bytes.length < 22) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const floor = Math.max(0, bytes.length - (65557 + 22));
    for (let eocd = bytes.length - 22; eocd >= floor; eocd--) {
      if (view.getUint32(eocd, true) !== 0x06054b50) continue;
      const total = view.getUint16(eocd + 10, true);
      const cdOff = view.getUint32(eocd + 16, true);
      if (total === 0xffff) return null; // zip64 — no total rather than a misparse
      const out: ZipEntry[] = [];
      let p = cdOff;
      let ok = true;
      for (let i = 0; i < total; i++) {
        // same row cap as the tar walk: stop reading the directory at the limit
        if (maxEntries !== undefined && out.length >= maxEntries) break;
        if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) {
          ok = false;
          break;
        }
        const nameLen = view.getUint16(p + 28, true);
        const nameBytes = bytes.slice(p + 46, p + 46 + nameLen);
        // general-purpose flag (+8) bit 11 = UTF-8; otherwise the name is in
        // a legacy codepage (cp437/latin1) — decoding it as UTF-8 would
        // produce mojibake keys that match nothing (and previously extracted
        // as silent 0-byte files)
        // eslint-disable-next-line no-bitwise
        const rawName =
          (view.getUint16(p + 8, true) & 0x800) !== 0
            ? Buffer.from(nameBytes).toString("utf8")
            : Buffer.from(nameBytes).toString("latin1");
        // version-made-by is version(+4)/os(+5): unix attrs are valid only for os 3
        // eslint-disable-next-line no-bitwise
        const mode = view.getUint8(p + 5) === 3 ? view.getUint32(p + 38, true) >>> 16 : 0;
        out.push({
          name: rawName,
          dir: rawName.endsWith("/"),
          // eslint-disable-next-line no-bitwise
          symlink: mode !== 0 && (mode & 0o170000) === 0o120000,
          mode,
          size: view.getUint32(p + 24, true),
        });
        p += 46 + view.getUint16(p + 28, true) + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
      }
      if (ok) return out;
    }
    return null;
  } catch {
    return null;
  }
};

// cooperative stop checks ride the two control channels the spawn lane has
// equivalents for: ✕ (isCancelled) and the hung-tool backstop (timeoutMs).
// The deadline is computed ONCE at runJsArchive entry and threaded through
// every lane; the checks below run only between entries (the walk loops,
// the extract write loops, the gates before a heavy tail). Long single
// stretches stay unpreemptible — a hung Bun.file(abs).bytes() await, the
// gunzipSync/unzipSync decompress, Bun.Archive.extract/.bytes() and the
// zip tail write never reach a poll — so the deadline bounds entry-granular
// work only, and expiry noticed right after such a stretch still reports
// failure (mirroring the spawn lane, whose kill lands mid-stretch). On
// expiry the lane resolves the js-lane failure shape { code: 2, stderr },
// never the cancel shape { code: 0 }: fileops reads code 0 as "cancelled,
// nothing written" only via prog.cancelled, and a timeout with
// prog.cancelled false would otherwise land as a false success.
type ArchiveDeadline = number | null;
const isExpired = (deadline: ArchiveDeadline): boolean => deadline !== null && Date.now() >= deadline;
const timeoutResult = (opts: ArchiveRunOpts): ArchiveRunResult => ({
  code: 2,
  stdout: "",
  stderr: `timed out after ${opts.timeoutMs}ms`,
});
const stopRequested = (opts: ArchiveRunOpts, deadline: ArchiveDeadline): boolean =>
  opts.isCancelled?.() === true || isExpired(deadline);

// follow-stat gate before any Bun.file().bytes() read in the create walks: a
// FIFO/device/socket node (or a dangling link) would block the read forever
// and wedge the serial queue, since the stop checks only run between
// entries. Symlink->regular passes (stat follows); the caller throws into
// its existing code-2 catch, naming the node.
const requireRegularFile = (abs: string, tool: string): void => {
  let fst: Stats | undefined;
  try {
    fst = statSync(abs, { throwIfNoEntry: false });
  } catch {
    fst = undefined;
  }
  if (!fst?.isFile()) throw new Error(`cannot archive ${abs}: not a regular file: install ${tool}`);
};

// one shared selection walk for both js create lanes (vanished entries skip,
// cancel/pause checked between entries): the per-node sink is the only
// caller-specific part. Returns false when the walk stopped early.
const walkSelection = async (
  names: string[],
  parent: string,
  opts: ArchiveRunOpts,
  deadline: ArchiveDeadline,
  onNode: (rel: string, abs: string, st: Stats) => Promise<boolean>,
): Promise<boolean> => {
  const walk = async (rel: string): Promise<boolean> => {
    const abs = path.join(parent, rel);
    let st: Stats | undefined;
    try {
      st = await lstat(abs);
    } catch {
      return true; // vanished mid-walk: skip (spawn warns exit-1 and proceeds too)
    }
    if (!(await onNode(rel, abs, st))) return false;
    if (st.isDirectory()) {
      for (const kid of await readdir(abs)) {
        if (stopRequested(opts, deadline)) return false;
        await opts.pauseGate?.();
        if (stopRequested(opts, deadline)) return false;
        if (!(await walk(path.join(rel, kid)))) return false;
      }
    }
    return true;
  };
  for (const n of names) {
    if (stopRequested(opts, deadline)) return false;
    await opts.pauseGate?.();
    if (stopRequested(opts, deadline)) return false;
    if (!(await walk(n))) return false;
  }
  return true;
};

const jsTarCompress = async (
  names: string[],
  parent: string,
  outFile: string,
  gzip: boolean,
  opts: ArchiveRunOpts,
  deadline: ArchiveDeadline,
): Promise<ArchiveRunResult> => {
  try {
    const rec: Record<string, Uint8Array> = {};
    let held = 0;
    let exec = 0;
    let links = 0;
    const done = await walkSelection(names, parent, opts, deadline, async (rel, abs, st) => {
      const key = rel.split(path.sep).join("/");
      if (st.isDirectory()) {
        rec[`${key}/`] = new Uint8Array(0);
        opts.onLine?.(rel);
        return true;
      }
      // gate BEFORE the read (and the held accounting after it): a FIFO or
      // device node would block bytes() forever, dangling links fail loudly
      // here instead of via a read ENOENT — same code-2 shape either way
      requireRegularFile(abs, "tar");
      // links land as their target's bytes — Bun.Archive has no link entries.
      // Counted here so fileops can warn via onLoss without a second walk.
      if (st.isSymbolicLink()) links++;
      // eslint-disable-next-line no-bitwise
      else if ((st.mode & 0o111) !== 0) exec++;
      const data = await Bun.file(abs).bytes();
      held += data.length;
      if (held > JS_ARCHIVE_MEMORY_LIMIT)
        throw new Error(`source too large for fallback (>${JS_ARCHIVE_MEMORY_LIMIT / 1048576}MB held): install tar`);
      rec[key] = data;
      opts.onLine?.(rel);
      return true;
    });
    if (!done) return isExpired(deadline) ? timeoutResult(opts) : { code: 0, stdout: "", stderr: "" };
    // one last gate before the heavy serialize+write tail (a walk of many
    // small files can hand hundreds of MB to this single uninterruptible
    // stretch — don't start it on an already-cancelled op; the rechecks
    // after the pause catch a pause that spans the deadline or a cancel)
    if (isExpired(deadline)) return timeoutResult(opts);
    if (opts.isCancelled?.() === true) return { code: 0, stdout: "", stderr: "" };
    await opts.pauseGate?.();
    if (isExpired(deadline)) return timeoutResult(opts);
    if (opts.isCancelled?.() === true) return { code: 0, stdout: "", stderr: "" };
    // NOTE: Bun.write(out, arch) ignores { compress } on 1.4.0 (writes raw
    // tar — probed) and Bun.file refs write 0-byte entries (#28459): bytes
    // in, .bytes() out is the only correct sink until upstream fixes both.
    const arch = new Bun.Archive(rec, gzip ? { compress: "gzip" } : undefined);
    await Bun.write(outFile, await arch.bytes());
    opts.onLoss?.({ exec, links });
    return { code: 0, stdout: "", stderr: "" };
  } catch (err) {
    return { code: 2, stdout: "", stderr: errMessage(err) };
  }
};

const jsTarExtract = async (
  file: string,
  destDir: string,
  gunzip: boolean,
  opts: ArchiveRunOpts,
  deadline: ArchiveDeadline,
): Promise<ArchiveRunResult> => {
  try {
    // stat BEFORE the read: the guard must fire before the load it guards
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) return { code: 2, stdout: "", stderr: `cannot read ${file}` };
    if (st.size > JS_ARCHIVE_MEMORY_LIMIT)
      return { code: 2, stdout: "", stderr: `archive too large for fallback: install tar` };
    const raw = await Bun.file(file).bytes();
    const data = gunzip ? Bun.gunzipSync(raw) : raw;
    if (data.length > JS_ARCHIVE_MEMORY_LIMIT)
      return { code: 2, stdout: "", stderr: `archive too large for fallback: install tar` };
    if (isExpired(deadline)) return timeoutResult(opts);
    if (opts.isCancelled?.() === true) return { code: 0, stdout: "", stderr: "" };
    // Bun.Archive.extract restores modes/symlinks/empty dirs of real
    // tarballs (probed) — the create-side loss above doesn't apply here.
    // No per-entry callback exists, so progress lands as one honest jump.
    const n = await new Bun.Archive(data).extract(destDir);
    for (let i = 0; i < n; i++) {
      if (isExpired(deadline)) return timeoutResult(opts);
      if (opts.isCancelled?.() === true) break;
      opts.onLine?.("entry");
    }
    return { code: 0, stdout: "", stderr: "" };
  } catch (err) {
    return { code: 2, stdout: "", stderr: errMessage(err) };
  }
};

const jsZipCompress = async (
  names: string[],
  parent: string,
  outFile: string,
  opts: ArchiveRunOpts,
  deadline: ArchiveDeadline,
): Promise<ArchiveRunResult> => {
  // lazy import INSIDE the guarded promise: only zip-fallback runs pay the
  // module load (~84ms cold, benched) — and an import failure resolves
  // {code:2} instead of rejecting into fileops' fire-and-forget `void`.
  // First resolve wins per spec, so no settled flag is needed.
  return new Promise<ArchiveRunResult>((resolve) => {
    const done = (r: ArchiveRunResult): void => resolve(r);
    (async () => {
      try {
        const { Zip, ZipDeflate, ZipPassThrough } = await import("fflate");
        const chunks: Uint8Array[] = [];
        let outBytes = 0;
        const zip = new Zip((err, data, final) => {
          if (err) {
            done({ code: 2, stdout: "", stderr: errMessage(err) });
            return;
          }
          if (data.length) {
            chunks.push(data);
            outBytes += data.length;
          }
          if (final) {
            Bun.write(outFile, Buffer.concat(chunks)).then(
              () => done({ code: 0, stdout: "", stderr: "" }),
              (e: unknown) => done({ code: 2, stdout: "", stderr: errMessage(e) }),
            );
          }
        });
        const overLimit = (): boolean => outBytes > JS_ARCHIVE_MEMORY_LIMIT;
        try {
          let held = 0;
          const finished = await walkSelection(names, parent, opts, deadline, async (rel, abs, st) => {
            // output chunks live in RAM until zip.end(): bail loudly (code 2,
            // never a silent partial) past the limit on ANY entry kind
            if (overLimit())
              throw new Error(
                `source too large for fallback (>${JS_ARCHIVE_MEMORY_LIMIT / 1048576}MB held): install zip`,
              );
            const key = rel.split(path.sep).join("/");
            if (st.isDirectory()) {
              const d = new ZipPassThrough(`${key}/`);
              d.os = 3;
              // eslint-disable-next-line no-bitwise
              d.attrs = (st.mode << 16) >>> 0;
              zip.add(d);
              d.push(new Uint8Array(0), true);
              opts.onLine?.(rel);
              return true;
            }
            const f = new ZipDeflate(key, { level: 6 });
            // instance props, NOT ctor opts (ctor only reads level — probed:
            // opts form silently writes FAT defaults and drops exec bits)
            f.os = 3;
            if (st.isSymbolicLink()) {
              let target: string;
              try {
                target = await readlink(abs);
              } catch {
                return true; // raced away mid-walk: skip like a vanished file
              }
              // eslint-disable-next-line no-bitwise
              f.attrs = (0o120777 << 16) >>> 0;
              zip.add(f);
              f.push(new TextEncoder().encode(target), true);
            } else {
              // gate before the read: a FIFO/device node here would block
              // bytes() forever (symlinks took the readlink branch above)
              requireRegularFile(abs, "zip");
              // eslint-disable-next-line no-bitwise
              f.attrs = (st.mode << 16) >>> 0;
              zip.add(f);
              const data = await Bun.file(abs).bytes();
              held += data.length;
              if (held > JS_ARCHIVE_MEMORY_LIMIT || overLimit())
                throw new Error(
                  `source too large for fallback (>${JS_ARCHIVE_MEMORY_LIMIT / 1048576}MB held): install zip`,
                );
              f.push(data, true);
            }
            opts.onLine?.(rel);
            return true;
          });
          if (!finished) {
            done(isExpired(deadline) ? timeoutResult(opts) : { code: 0, stdout: "", stderr: "" });
            return;
          }
          // expiry or a cancel during the last entry (or its pre-entry
          // pause) has no later poll — recheck before the finalizing
          // zip.end() tail, or the fflate callback would still write the
          // archive as code 0
          if (isExpired(deadline)) {
            done(timeoutResult(opts));
            return;
          }
          if (opts.isCancelled?.() === true) {
            done({ code: 0, stdout: "", stderr: "" });
            return;
          }
          zip.end();
        } catch (err) {
          done({ code: 2, stdout: "", stderr: errMessage(err) });
        }
      } catch (err) {
        done({ code: 2, stdout: "", stderr: errMessage(err) });
      }
    })();
  });
};

const jsZipExtract = async (
  file: string,
  destDir: string,
  opts: ArchiveRunOpts,
  deadline: ArchiveDeadline,
): Promise<ArchiveRunResult> => {
  try {
    const { unzipSync } = await import("fflate");
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) return { code: 2, stdout: "", stderr: `cannot read ${file}` };
    if (st.size > JS_ARCHIVE_MEMORY_LIMIT)
      return { code: 2, stdout: "", stderr: `archive too large for fallback: install unzip` };
    const raw = await Bun.file(file).bytes();
    const entries = readZipEntries(raw);
    if (!entries) return { code: 2, stdout: "", stderr: `cannot list ${file}` };
    const total = entries.reduce((n, e) => n + e.size, 0);
    if (total > JS_ARCHIVE_MEMORY_LIMIT)
      return { code: 2, stdout: "", stderr: `archive too large for fallback: install unzip` };
    if (isExpired(deadline)) return timeoutResult(opts);
    if (opts.isCancelled?.() === true) return { code: 0, stdout: "", stderr: "" };
    const map = unzipSync(raw);
    const base = path.resolve(destDir);
    // skipped = REFUSED before any disk write (unsafe name, undecodable
    // member): counted, not silent, because the spawn lane exits >=1 on them.
    // A write that FAILS (ENOSPC/EACCES) is not a skip — it escapes to the
    // outer catch as code 2, so a partial extraction never reads as success.

    // real path of the nearest EXISTING ancestor of p (p itself when it
    // exists), or null when even the root cannot be resolved
    const nearestRealAncestor = (p: string): string | null => {
      for (let probe = p; ; probe = path.dirname(probe)) {
        try {
          return realpathSync(probe);
        } catch {
          if (probe === path.dirname(probe)) return null;
        }
      }
    };
    const realUnder = (realBase: string, p: string): boolean =>
      p === realBase || p.startsWith(`${realBase}${path.sep}`);
    let skipped = 0;
    const writeOne = (e: (typeof entries)[number]): boolean => {
      // empty names and escapes never touch disk: skip, don't fail (spawn
      // unzip has its own rules; a new parser must not add a traversal).
      if (!e.name) return false;
      const dest = path.resolve(base, e.name);
      if (dest !== base && !dest.startsWith(`${base}${path.sep}`)) return false;
      if (e.dir) {
        mkdirSync(dest, { recursive: true });
      } else if (!e.symlink) {
        const data = map[e.name];
        if (!data) return false; // undecodable entry: skip rather than a 0-byte success file
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, Buffer.from(data));
        // mask to rwx: never restore setuid/setgid/sticky from an archive,
        // and one bad mode skips its file instead of aborting the op
        try {
          // eslint-disable-next-line no-bitwise
          if (e.mode !== 0) chmodSync(dest, e.mode & 0o777);
        } catch {}
      }
      // links land DEAD LAST (second pass below): an entry that resolves
      // through an on-disk link would otherwise write outside staging.
      return true;
    };
    for (const e of entries) {
      if (e.symlink) continue;
      if (isExpired(deadline)) return timeoutResult(opts);
      if (opts.isCancelled?.() === true) return { code: 0, stdout: "", stderr: "" };
      await opts.pauseGate?.();
      if (isExpired(deadline)) return timeoutResult(opts);
      if (opts.isCancelled?.() === true) return { code: 0, stdout: "", stderr: "" };
      if (!writeOne(e)) skipped++;
      opts.onLine?.(e.name);
    }
    for (const e of entries) {
      if (!e.symlink) continue;
      if (isExpired(deadline)) return timeoutResult(opts);
      if (opts.isCancelled?.() === true) return { code: 0, stdout: "", stderr: "" };
      await opts.pauseGate?.();
      if (isExpired(deadline)) return timeoutResult(opts);
      if (opts.isCancelled?.() === true) return { code: 0, stdout: "", stderr: "" };
      const dest = e.name ? path.resolve(base, e.name) : null;
      const data = e.name ? map[e.name] : undefined;
      // unsafe target or undecodable member: refused before touching disk
      if (!dest || (dest !== base && !dest.startsWith(`${base}${path.sep}`)) || !data) skipped++;
      else {
        const parent = path.dirname(dest);
        // an earlier link in this pass (a -> /outside) would be followed by
        // mkdir: refuse when the nearest EXISTING ancestor resolves outside,
        // before anything is created
        let realBase: string | null = null;
        let ancestor: string | null = null;
        try {
          realBase = realpathSync(base);
          ancestor = nearestRealAncestor(parent);
        } catch {}
        if (realBase === null || ancestor === null || !realUnder(realBase, ancestor)) skipped++;
        else {
          mkdirSync(parent, { recursive: true });
          // defense in depth: the parent we just made must still resolve inside
          let realParent: string | null = null;
          try {
            realParent = realpathSync(parent);
          } catch {}
          if (realParent !== null && realUnder(realBase, realParent))
            symlinkSync(Buffer.from(data).toString("utf8"), dest);
          else skipped++;
        }
      }
      opts.onLine?.(e.name);
    }
    // exit 1 is the cross-lane "warning" (some members skipped): fileops keeps
    // the stage like the spawn path instead of discarding it
    if (skipped > 0) return { code: 1, stdout: "", stderr: `${skipped} entr${skipped === 1 ? "y" : "ies"} skipped` };
    return { code: 0, stdout: "", stderr: "" };
  } catch (err) {
    return { code: 2, stdout: "", stderr: errMessage(err) };
  }
};

export const runJsArchive = (task: ArchiveTask, opts: ArchiveRunOpts): Promise<ArchiveRunResult> => {
  // the spawn lane's timeoutMs, translated to a deadline for the lanes with
  // no child to kill: computed once here so every between-entries poll in
  // the lane shares the same budget (see the stop helpers above for what
  // stays unpreemptible). Absent/zero timeoutMs = no deadline, as before.
  const deadline: ArchiveDeadline = opts.timeoutMs && opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : null;
  if (task.op === "extract" && task.fmt === "zip") return jsZipExtract(task.file, task.destDir, opts, deadline);
  if (task.op === "extract") return jsTarExtract(task.file, task.destDir, task.fmt === "tar.gz", opts, deadline);
  if (task.op === "compress" && task.fmt === "zip")
    return jsZipCompress(task.names, task.parent, task.outFile, opts, deadline);
  return jsTarCompress(task.names, task.parent, task.outFile, task.fmt === "tar.gz", opts, deadline);
};
