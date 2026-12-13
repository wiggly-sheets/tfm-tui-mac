// --- Archive orchestration: extract/compress staging, containment sweep,
// conflict handling, undo units and progress. The argv/child engine lives in
// ./archive (pure, sink-injected); the transfer factory (./fileops) owns the
// serial queue, the progress state, the undo stack and the sudo seams and
// hands them in here. No renderer imports. ---
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { link, lstat, mkdir, readdir, readlink, rm } from "node:fs/promises";
import { swallow } from "../app/log";
import {
  errCode,
  extractStageName,
  failSuffix,
  fileIdOf,
  fsErrText,
  fsMove,
  keepExtractStage,
  pathOccupied,
  shouldToast,
  tmpName,
  trashIfSameFile,
  uniqueTarget,
  xdgTrashMove,
} from "./fsutil";
import {
  ARCHIVE_TIMEOUT_MS,
  commonParent,
  compressionExt,
  countArchiveEntries,
  detectArchiveFormat,
  firstUnsafeMember,
  runArchiveTask,
  runArchiveTool,
  uniqueArchiveTarget,
  type ArchiveFormat,
  type ArchiveRun,
  type CompressionFormat,
} from "./archive";
import type { ResolveCollision } from "./collision";
import type { UndoStep, UndoUnit } from "../app/undo";
import type { FileOpsCtx } from "./fileops-types";

export type ArchiveOpsDeps = {
  ctx: FileOpsCtx;
  // trash-lane platform (darwin native, xdg-shaped in tests)
  platform: string;
  queue: { enqueue<T>(fn: () => Promise<T>): Promise<T> };
  guardOp: (noun: string, fn: () => Promise<void>) => Promise<void>;
  vetoedByPlugin: (op: string, paths: string[], dest?: string) => boolean;
  preScan: (srcs: string[], withBytes: boolean) => Promise<{ files: number; bytes: number; armed: boolean }>;
  finishOpSummary: (
    op: string,
    noun: string,
    successText: string,
    msg: string,
    paths: string[],
    dest: string | undefined,
    cancelled: boolean,
    failed: number,
  ) => void;
  collision: ResolveCollision;
  // one password gate per op, memoized (elevate.makeSudoGate)
  sudoGate: (label: string) => () => Promise<boolean>;
};

export const makeArchiveOps = (deps: ArchiveOpsDeps) => {
  const { ctx, platform, queue, guardOp, vetoedByPlugin, preScan, finishOpSummary, collision, sudoGate } = deps;
  const { prog } = ctx;
  const runArchive: ArchiveRun = ctx.runArchive ?? runArchiveTool;
  const archiveWhich = ctx.archiveWhich ?? Bun.which;
  const listArchive =
    ctx.listArchive ?? ((fmt: ArchiveFormat, file: string) => countArchiveEntries(fmt, file, runArchive, archiveWhich));
  // one task call per archive op: spawn when tools exist, in-process fallback
  // otherwise. Cooperative hooks (no child to signal on the js lane — ✕/pause
  // flow through prog like the spawn path).
  const runArchiveOp = (
    task: Parameters<typeof runArchiveTask>[0],
    opts: { onLine?: (line: string) => void; cwd?: string; onLoss?: (loss: { exec: number; links: number }) => void },
  ): Promise<{ code: number; stdout: string; stderr: string }> =>
    runArchiveTask(task, {
      run: runArchive,
      which: archiveWhich,
      cwd: opts.cwd,
      onLine: opts.onLine,
      onChild: onArchiveChild,
      isCancelled: () => prog.cancelled,
      pauseGate: () => ctx.pauseGate(),
      onLoss: opts.onLoss,
      // hung-tool backstop (a wedged tar/7z holds the serial queue, and
      // quit/restart refuse while busy): generous enough for multi-GB
      // archives, fatal only for a truly stuck child
      timeoutMs: ARCHIVE_TIMEOUT_MS,
    });

  // archive progress helpers: reset shared flags per op (stale-cancel lesson),
  // arm the toast only when the total clears shouldToast
  const resetProg = (): void => {
    prog.paused = false;
    prog.cancelled = false;
    prog.doneFiles = 0;
    prog.bytes = 0;
    prog.totalFiles = 0;
    prog.totalBytes = 0;
  };
  const setProgVerb = (verb: string, totalFiles: number, totalBytes = 0): void => {
    prog.verb = verb;
    prog.totalFiles = totalFiles;
    prog.totalBytes = totalBytes;
  };
  const armProgressToast = (): void => {
    if (shouldToast(prog.totalBytes, prog.totalFiles)) {
      prog.active = true;
      ctx.showProgressToast();
      ctx.paintProgress(true);
    }
  };
  // register the live child so the toast's ✕ kills it (SIGKILL, SIGCONT first
  // when paused) and the pause button stops/resumes it (SIGSTOP/SIGCONT) —
  // archive tools report no bytes, so the ReadStream path never applies
  const onArchiveChild = (child: ChildProcess): void => {
    prog.processCancel = () => {
      // SIGCONT first: a paused (SIGSTOPped) child ignores SIGTERM/SIGKILL
      // until it is resumed, and a stuck child would lock the serial op queue
      try {
        child.kill("SIGCONT");
      } catch {}
      try {
        child.kill("SIGKILL");
      } catch {}
    };
    prog.processPause = () => {
      if (!child.pid) return;
      try {
        process.kill(child.pid, prog.paused ? "SIGSTOP" : "SIGCONT");
      } catch {}
    };
  };
  const clearArchiveChild = (): void => {
    prog.processCancel = null;
    prog.processPause = null;
  };

  // first actionable stderr line of a failure. 7z -bso2 moved its whole entry
  // log to stderr, so a 7z failure opens with the version banner — report the
  // trailing error block (Error:/errno lines, probed) instead. No other tool's
  // stderr opens with that banner, so they keep the head untouched.
  const firstErrLine = (s: string): string => {
    const lines: string[] = [];
    for (const line of s.split("\n")) {
      const t = line.trim();
      if (t) lines.push(t);
    }
    const [head] = lines;
    if (head && /^(7-Zip|p7zip) /.test(head)) return lines.at(-1) ?? "";
    return head ?? "";
  };

  // Spawn-lane containment: the js lane skips `..`/absolute members, but
  // tar/unzip/7z write them relative to the staging dir — `../evil` lands in
  // destDir (or above) unseen by the stage readdir. Snapshot destDir (+parent
  // for `../../`) across the tool run; anything new that isn't the stage is an
  // escape artifact — trash it (recoverable, never rm) and refuse the archive.
  // Symlinks inside staging that resolve outside it are unlinked for the same
  // reason (a later write through the link escapes staging).
  const snapshotNames = async (dir: string): Promise<Set<string>> => {
    try {
      return new Set(await readdir(dir));
    } catch {
      return new Set();
    }
  };
  const sanitizeStagedLinks = async (stage: string): Promise<number> => {
    const base = path.resolve(stage);
    let removed = 0;
    const stack: string[] = [base];
    while (stack.length) {
      const cur = stack.pop() as string;
      let kids: string[];
      try {
        kids = await readdir(cur);
      } catch {
        continue;
      }
      for (const k of kids) {
        const abs = path.join(cur, k);
        let st: { isDirectory(): boolean; isSymbolicLink(): boolean };
        try {
          st = await lstat(abs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          let target: string;
          try {
            target = path.resolve(path.dirname(abs), await readlink(abs));
          } catch {
            continue;
          }
          if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
            try {
              await rm(abs, { force: true });
              removed++;
            } catch (err) {
              ctx.log(`staging link cleanup failed ${abs}: ${fsErrText(err)}`);
            }
          }
        } else if (st.isDirectory()) stack.push(abs);
      }
    }
    return removed;
  };

  const extractArchive = (files: string[], destDir: string): Promise<void> => {
    if (vetoedByPlugin("extract", files, destDir)) return Promise.resolve();
    return queue.enqueue(() => guardOp("Extract", () => extractArchiveInner(files, destDir)));
  };

  const extractArchiveInner = async (files: string[], destDir: string): Promise<void> => {
    if (!files.length) {
      ctx.notify("Nothing to extract", "extract", "info");
      return;
    }
    if (destDir.includes("://")) {
      ctx.notify("Can't extract here", "extract", "error");
      return;
    }
    resetProg();
    const units: UndoUnit[] = [];
    const dUnits: UndoStep[] = [];
    const failWhy = new Set<string>();
    // The extraction stage's state — ONE tagged record per archive:
    //   "extracting" — the tool is writing into the stage.
    //   "landing"    — the extracted members are being moved out into destDir.
    //   "kept"       — a member could NOT be moved: the stage still holds the
    //                  user's data → it must NOT be deleted with it.
    type ExtractStage = {
      path: string;
      phase: "extracting" | "landing" | "kept";
      /** the members that could not be moved into destDir (still in the stage) */
      remaining: string[];
    };
    const staging: ExtractStage[] = [];
    // the stages that still hold members which could not land — their paths
    // go into the report (the data is kept, not dropped)
    const keptStages: { path: string; remaining: string[] }[] = [];
    let ok = 0;
    let skipped = 0;
    let failed = 0;
    let cancelled = false;
    // one password gate per op
    const needSudo = sudoGate("extract");
    let usedSudo = false;
    try {
      // one total across all archives so the bar doesn't reset per file
      let totalFiles = 0;
      for (const f of files) {
        const fmt = detectArchiveFormat(f);
        if (fmt && existsSync(f)) totalFiles += await listArchive(fmt, f);
      }
      setProgVerb("extracting", totalFiles);
      armProgressToast();
      for (const file of files) {
        if (cancelled || prog.cancelled) {
          cancelled = true;
          break;
        }
        const fmt = detectArchiveFormat(file);
        if (!fmt || !existsSync(file)) {
          skipped++;
          continue;
        }
        // zip-slip preflight: a tool handed `../evil` writes it relative to the
        // staging dir, i.e. OUTSIDE it. Member NAMES (absolute, drive-letter,
        // `..`) are refused before any tool runs on every listable lane. An
        // escaping symlink is refused preflight only where the listing carries
        // its target (the in-process tar header walk): spawn-lane listings
        // (tar -t, unzip -Z1, 7z l) print bare names, so there
        // sanitizeStagedLinks cuts the link AFTER the tool and the snapshot
        // sweep (destDir and its parent only) is the containment backstop.
        // Unlistable archives pass here. Residual risk: a tool that writes
        // THROUGH a staged link while extracting can escape to paths the sweep
        // never watches.
        const unsafe = await firstUnsafeMember(fmt, file, runArchive, archiveWhich, platform);
        if (unsafe) {
          failed++;
          failWhy.add(`${path.basename(file)}: ${unsafe}`);
          continue;
        }
        const stagePath = path.join(destDir, extractStageName());
        const stageBase = path.basename(stagePath);
        // containment snapshots: `../` members escape the stage into destDir
        // (or its parent for `../../`) — anything new there after the tool ran
        // is an escape artifact, never user data created through tfm (the
        // serial queue means no other op runs concurrently; external creates
        // in the window are trashed recoverably, never rm'd)
        const parentDir = path.dirname(path.resolve(destDir));
        const beforeDest = await snapshotNames(destDir);
        const beforeParent = parentDir === path.resolve(destDir) ? beforeDest : await snapshotNames(parentDir);
        await mkdir(stagePath, { recursive: true });
        const stage: ExtractStage = { path: stagePath, phase: "extracting", remaining: [] };
        staging.push(stage);
        const res = await runArchiveOp(
          { op: "extract", fmt, file, destDir: stagePath },
          {
            onLine: () => {
              prog.doneFiles++;
              ctx.paintProgress();
            },
          },
        );
        // escape sweep ALWAYS runs after the tool returns: a nonzero exit or a
        // cancel still leaves whatever `../` members the tool already wrote
        // outside staging. Trash them (recoverable) and refuse the archive.
        let escaped = 0;
        const afterDest = await snapshotNames(destDir);
        for (const name of afterDest) {
          if (name === stageBase || beforeDest.has(name)) continue;
          try {
            await xdgTrashMove(path.join(destDir, name), platform);
            escaped++;
          } catch (err) {
            ctx.log(`escape cleanup failed ${name}: ${fsErrText(err)}`);
          }
        }
        if (parentDir !== path.resolve(destDir)) {
          const afterParent = await snapshotNames(parentDir);
          const destBase = path.basename(path.resolve(destDir));
          for (const name of afterParent) {
            if (name === destBase || beforeParent.has(name)) continue;
            try {
              await xdgTrashMove(path.join(parentDir, name), platform);
              escaped++;
            } catch (err) {
              ctx.log(`escape cleanup failed ${name}: ${fsErrText(err)}`);
            }
          }
        }
        if (escaped) {
          failed++;
          failWhy.add(`archive wrote outside staging (${escaped} moved to trash)`);
        }
        if (prog.cancelled) {
          cancelled = true;
          break;
        }
        if (res.code !== 0 && res.code !== 1) {
          // exit 1 is a warning for tar/unzip/7z (some members skipped) — the
          // rest extracted fine, so don't discard the stage over it
          if (!escaped) {
            failed++;
            failWhy.add(firstErrLine(res.stderr) || "extract failed");
          }
          continue;
        }
        // warning-level exits (skipped members) still land in the debug trail —
        // the toast reports success like the spawn path, but the skip is on record
        if (res.code === 1 && res.stderr)
          ctx.log(`extract warnings ${path.basename(file)}: ${firstErrLine(res.stderr)}`);
        // refuse the archive: its staged content is from the same untrusted
        // member list, so nothing from it lands
        if (escaped) continue;
        const cutLinks = await sanitizeStagedLinks(stagePath);
        if (cutLinks) ctx.log(`staging links removed ${path.basename(file)}: ${cutLinks}`);
        let entries: string[];
        try {
          entries = await readdir(stagePath);
        } catch {
          entries = [];
        }
        // the members are moving out now — the stage's fate depends on
        // whether they all make it
        stage.phase = "landing";
        let movedHere = 0;
        for (const name of entries) {
          const src = path.join(stagePath, name);
          let target = path.join(destDir, name);
          if (pathOccupied(target)) {
            const c = await collision({ target, dir: destDir, base: name, remaining: 0, units, dUnits, needSudo });
            if (c.kind === "skip") {
              skipped++;
              continue;
            }
            if (c.kind === "failed") {
              failWhy.add(c.why);
              failed++;
              // the member is STILL in the stage (the conflict refused the
              // overwrite before any move): keep the stage, like the fsMove
              // catch below, or the finally block deletes the user's data
              stage.remaining.push(name);
              stage.phase = "kept";
              continue;
            }
            target = c.target;
            if (c.sudo) usedSudo = true;
          }
          try {
            // re-check right before the rename: a create can land between the
            // conflict decision and here, and rename() would silently clobber
            // it — bump to "name (copy)" (the no-clobber restore pattern)
            if (pathOccupied(target)) target = uniqueTarget(destDir, name);
            await fsMove(src, target);
            const tid = fileIdOf(target);
            units.push(() => trashIfSameFile(target, tid, ctx.log, platform));
            dUnits.push({ op: "trash", path: target, ...(tid ?? {}) });
            movedHere++;
          } catch (err) {
            failed++;
            // the member is STILL in the stage: the stage must not be
            // deleted with it (the extracted content is the user's data,
            // and the report must say where it went)
            failWhy.add(`${name}: ${fsErrText(err)}`);
            stage.remaining.push(name);
            stage.phase = "kept";
          }
        }
        // an archive that yielded nothing is not a success and must not
        // advertise an undo with no units. Collision-skips are already counted
        // per entry — only an empty archive adds an archive-level skip.
        if (movedHere) ok++;
        else if (!entries.length) skipped++;
      }
    } finally {
      clearArchiveChild();
      prog.active = false;
      for (const s of staging) {
        if (s.phase === "kept") {
          // the stage still holds members that could not land: KEEP it.
          // Rename it out of the swept temp shape (the crash-orphan sweep
          // deletes `.tfm-extract-<pid>-<rand8>`), so the next transfer
          // cannot remove the user's data behind their back, and put its
          // path into the report so the user can find it.
          try {
            const keptPath = await keepExtractStage(s.path);
            keptStages.push({ path: keptPath, remaining: s.remaining });
          } catch (err) {
            // the rename failed — the stage still holds the data, so it
            // stays where it is and the report names THAT path
            ctx.log(`extract stage keep failed ${s.path}: ${fsErrText(err)}`);
            keptStages.push({ path: s.path, remaining: s.remaining });
          }
          continue;
        }
        try {
          await rm(s.path, { recursive: true, force: true });
        } catch (err) {
          // a surviving .tfm-extract-* dir is hidden debris in the user's folder
          swallow("archive staging cleanup", err);
        }
      }
    }
    if (units.length)
      ctx.pushUndoBatch(`extract ${ok} archive${ok === 1 ? "" : "s"}`, units, [], { units: dUnits, redos: [] });
    ctx.renderAll();
    const bits = [cancelled ? `Extract cancelled (${ok} done)` : `Extracted ${ok} archive${ok === 1 ? "" : "s"}`];
    if (skipped) bits.push(`${skipped} skipped`);
    if (failed) bits.push(failSuffix(failed, failWhy));
    // the members that could not land are NOT lost: they are in a kept
    // stage, and the report says which ones and where they are
    for (const k of keptStages) {
      const names = k.remaining.length ? k.remaining.join(", ") : "members";
      bits.push(`kept ${names} at ${k.path}`);
    }
    if (units.length && !cancelled) bits.push(usedSudo ? "ctrl+z to undo (may need permission)" : "ctrl+z to undo");
    const msg = bits.join(" · ");
    finishOpSummary("extract", "Extract", `Extracted ${ok}`, msg, [...files], destDir, cancelled, failed);
  };

  const compressPaths = (paths: string[], format: CompressionFormat, destDir: string): Promise<void> => {
    if (vetoedByPlugin("compress", paths, destDir)) return Promise.resolve();
    return queue.enqueue(() => guardOp("Compress", () => compressPathsInner(paths, format, destDir)));
  };

  const compressPathsInner = async (paths: string[], format: CompressionFormat, destDir: string): Promise<void> => {
    if (destDir.includes("://")) {
      ctx.notify("Can't compress here", "compress", "error");
      return;
    }
    const srcs = paths.filter((p) => !p.includes("://") && pathOccupied(p));
    if (!srcs.length) {
      ctx.notify("Nothing to compress", "compress", "info");
      return;
    }
    resetProg();
    const units: UndoUnit[] = [];
    const dUnits: UndoStep[] = [];
    const failWhy = new Set<string>();
    // non-fatal caveats (fallback fidelity loss): surface as their own
    // summary bit — failWhy only renders when failed > 0
    const warns: string[] = [];
    let failed = 0;
    let cancelled = false;
    // one password gate per op
    const needSudo = sudoGate("compress");
    let usedSudo = false;
    const parent = commonParent(srcs);
    // relative to the common parent: a basename-only list silently drops
    // outside-cwd selections (two `foo`s in different dirs collapse to one)
    const names = srcs.map((p) => path.relative(parent, p));
    const ext = compressionExt(format);
    const onlySrc = srcs[0];
    const base = srcs.length === 1 && onlySrc !== undefined ? path.basename(onlySrc) : "archive";
    let out = path.join(destDir, `${base}${ext}`);
    if (pathOccupied(out)) {
      const c = await collision({
        target: out,
        dir: destDir,
        base,
        remaining: 0,
        units,
        dUnits,
        needSudo,
        unique: (dir, b) => uniqueArchiveTarget(dir, b, ext),
      });
      if (c.kind === "skip") {
        ctx.notify("Compress cancelled", "compress cancelled", "info");
        return;
      }
      if (c.kind === "failed") {
        ctx.notify("Replace failed — existing archive kept", "compress failed", "error");
        return;
      }
      out = c.target;
      if (c.sudo) usedSudo = true;
    }
    const tmp = tmpName(out);
    const scan = await preScan(srcs, false);
    prog.totalBytes = 0;
    setProgVerb("compressing", scan.files);
    if (scan.armed) {
      prog.active = true;
      ctx.paintProgress(true);
    } else armProgressToast();
    try {
      // tar-family fallback create drops exec bits and follows symlinks
      // (Bun.Archive's input is content-only) — the lane reports what it saw
      // via onLoss so the summary can warn without a second lstat walk.
      // Warn only when affected: plain trees stay silent, and zip needs no
      // note (the fflate lane preserves both and never fires onLoss).
      let loss = { exec: 0, links: 0 };
      const res = await runArchiveOp(
        { op: "compress", fmt: format, outFile: tmp, names, parent },
        {
          cwd: parent,
          onLine: () => {
            prog.doneFiles++;
            ctx.paintProgress();
          },
          onLoss: (l) => {
            loss = l;
          },
        },
      );
      if (prog.cancelled) {
        cancelled = true;
      } else if (res.code !== 0 && res.code !== 1) {
        // exit 1 is a warning (some inputs skipped/changed) — the produced
        // archive is usable, same rule the extract path already applies; only
        // >=2 is a real failure. Discarding a warning-level archive was the
        // asymmetry (extract tolerated 1, compress did not).
        failed++;
        failWhy.add(firstErrLine(res.stderr) || "compress failed");
      } else {
        // Exclusive landing, like the transfer engine: link() onto the
        // sibling tmp fails EEXIST atomically instead of a POSIX rename
        // silently replacing an occupant created during the pre-scan or
        // the tool run (another instance, a script, a sync tool). On
        // EEXIST bump to the next copy name and retry the link; any other
        // error (e.g. a filesystem without hardlinks) throws to the catch
        // below as a loud failure — the occupant is never clobbered.
        let landed = out;
        const attempted = new Set<string>([landed]);
        for (;;) {
          try {
            await link(tmp, landed);
            break;
          } catch (err) {
            if (errCode(err) !== "EEXIST") throw err;
            attempted.add(landed);
            landed = uniqueArchiveTarget(destDir, base, ext);
            if (attempted.has(landed)) {
              // uniqueArchiveTarget probes with pathOccupied, but the
              // probe-to-link race means the candidate can be occupied by
              // the time link() retries — and the next probe can re-suggest
              // an already-attempted name. Retrying that candidate would
              // spin on EEXIST forever. Walk the same (copy) numbering past
              // every name already attempted; each EEXIST grows the set, so
              // the loop always progresses to a fresh candidate.
              for (let i = 2; ; i++) {
                const alt = path.join(destDir, i === 2 ? `${base} (copy)${ext}` : `${base} (copy ${i - 1})${ext}`);
                if (!attempted.has(alt)) {
                  landed = alt;
                  break;
                }
              }
            }
          }
        }
        out = landed;
        await rm(tmp, { force: true });
        const oid = fileIdOf(out);
        units.push(() => trashIfSameFile(out, oid, ctx.log, platform));
        dUnits.push({ op: "trash", path: out, ...(oid ?? {}) });
        const n = loss.exec + loss.links;
        if (n > 0) warns.push(`${n} stored without exec/symlink (no tar)`);
      }
    } catch (err) {
      failed++;
      failWhy.add(fsErrText(err));
    } finally {
      // success already unlinked tmp; force rm is a no-op then and the
      // cancel/fail cleanup otherwise
      try {
        await rm(tmp, { force: true });
      } catch (err) {
        swallow("compress temp cleanup", err);
      }
      clearArchiveChild();
      prog.active = false;
    }
    if (units.length) ctx.pushUndoBatch(`compress ${path.basename(out)}`, units, [], { units: dUnits, redos: [] });
    ctx.renderAll();
    const bits = [cancelled ? "Compress cancelled" : `Compressed ${path.basename(out)}`];
    if (failed) bits.push(failSuffix(failed, failWhy));
    if (!failed && !cancelled && warns.length) bits.push(...warns);
    if (!failed && !cancelled) bits.push(usedSudo ? "ctrl+z to undo (may need permission)" : "ctrl+z to undo");
    const msg = bits.join(" · ");
    finishOpSummary("compress", "Compress", `${base}${ext}`, msg, srcs, out, cancelled, failed);
  };

  return { extractArchive, compressPaths };
};
