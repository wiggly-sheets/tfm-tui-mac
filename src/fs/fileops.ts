// --- File operations orchestration: every destructive-but-reversible op
// (copy/move/paste/rename) funnels through runTransfer/performRename here so
// overrides are asked once (conflict policy) and undo covers the whole batch.
// The copy engine lives in ./transfer (pure, sink-injected) and the progress
// toast in ./ui-progress — this factory owns the wiring between them. Same
// seam as grid-input.ts: no renderer imports. ---

import path from "node:path";
import { lstat, readdir, rm, rename as fsRename } from "node:fs/promises";
import { swallow } from "../app/log";
import {
  awaitXattrQueue,
  errCode,
  failSuffix,
  type FileId,
  fileIdMatches,
  fileIdOf,
  fsErrText,
  fsMove,
  isCrashedExtractStage,
  isReallyWithinOrEqual,
  isWithinOrEqual,
  pathOccupied,
  rmTrashInfoForPath,
  safeRestoreMove,
  sameFile,
  shouldToast,
  SourceRemovalFailedError,
  trashIfSameFile,
  uniqueTarget,
  xdgTrashMove,
  crossDevice as fsCrossDevice,
} from "./fsutil";
import { defaultSudoExec, isPrivilegeError, makeSudoGate } from "./elevate";
import { AlreadyExistsError, copyTreeProgress, makeTransferSink, scanTree } from "./transfer";
import { makeSudoMove } from "./sudo-move";
import { makeFileOpsClipboard } from "./fileops-clipboard";
import { makeArchiveOps } from "./archive-ops";
import { makeCollision, type CollisionDeps } from "./collision";
import { sharedOpQueue } from "../lib/op-queue";
import { checkPluginVeto, sharedPluginHooks } from "../lib/plugin-hooks";
import { restoreUnit } from "../app/undo";
import type { UndoStep, UndoUnit } from "../app/undo";

import type { FileOpsCtx } from "./fileops-types";

export type { FileOpsCtx };

// Per-file transfer attempt: what the copy engine produced and what the
// recovery helpers must undo. One record instead of five loop locals, so
// recoverPrivileged/cleanupHalfCopy can own their logic.
type TransferAttempt = {
  src: string;
  target: string;
  copyId: FileId | null;
  copiedHere: boolean;
  sourceRemovalFailed: boolean;
};

// pid embedded in a temp name (`<name>.tfm-part-<pid>-<rand8>`,
// `.tfm-extract-<pid>-<rand8>`). Shapes live in ./fsutil; this only reads the
// pid back out so the crash sweep can tell live debris from a dead process's.
const tempOwnerPid = (name: string): number | null => {
  const m = /\.tfm-part-(\d+)-[0-9a-z]{8}$/.exec(name) ?? /^\.tfm-extract-(\d+)-[0-9a-z]{8}$/.exec(name);
  return m ? Number(m[1]) : null;
};

// do two paths name the SAME on-disk entry? Lexical resolution cannot tell:
// /tmp is a symlink to /private/tmp on macOS, so the same file has two
// spellings. dev+ino is identity (lstat: a symlink is its own entry, so
// trashing it never destroys its target).
const sameEntry = (a: string, b: string): boolean => {
  const ia = fileIdOf(a);
  if (ia === null) return false;
  const ib = fileIdOf(b);
  return ib !== null && ia.dev === ib.dev && ia.ino === ib.ino;
};

// is the temp name's owner still running? EPERM means "alive, not ours".
const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) === "EPERM";
  }
};

export const makeFileOps = (ctx: FileOpsCtx) => {
  const { prog, conflict } = ctx;
  // trash-lane platform (darwin = native Finder trash, hermetic xdg-style in
  // tests via ctx.platform)
  const platform = ctx.platform;
  const queue = sharedOpQueue();
  // Shared op-summary tail (transfer/extract/compress — the three tails with
  // the same shape): joined message + toast finish (noun variants) + leveled
  // notify + plugin emit. Bulk rename's tail differs (no toast, title/level
  // co-vary) — it stays inline.
  const finishOpSummary = (
    op: string,
    noun: string,
    successText: string,
    msg: string,
    paths: string[],
    dest: string | undefined,
    cancelled: boolean,
    failed: number,
  ): void => {
    if (prog.toastUp) {
      ctx.finishProgressToast(cancelled ? `✗ ${noun} cancelled` : failed ? `✗ ${noun} failed` : `✓ ${successText}`);
    }
    if (cancelled) ctx.notify(msg, `${op} cancelled`, "info");
    else if (failed > 0) ctx.notify(msg, `${op} failed`, "error");
    else ctx.notify(msg, op, "success");
    try {
      ctx.onFileOp?.(op, paths, dest, { cancelled, failed });
    } catch {}
  };
  // Pre-scan in "counting" mode (nautilus' "Preparing…" counter): a huge
  // source tree used to run scanTree in total silence — seconds of dead UI
  // before the first honest total exists. The toast arms mid-scan once the
  // scan is demonstrably big (>1000 files) or slow (>400ms), so small ops
  // never pay a toast flicker. `armed` tells the caller the toast is already
  // up: keep it for the transfer even if the totals later look toastless
  // (slow disk + small tree is exactly when the user needs to see liveness).
  const preScan = async (
    srcs: string[],
    withBytes: boolean,
  ): Promise<{ files: number; bytes: number; armed: boolean }> => {
    let files = 0,
      bytes = 0,
      armed = false;
    const t0 = Date.now();
    prog.counting = true;
    prog.doneFiles = 0;
    try {
      for (const s of srcs) {
        // ✕ during a long pre-scan must stop the scan, not just the later loop
        if (prog.cancelled) break;
        const base = files;
        try {
          const r = await scanTree(s, (f) => {
            if (prog.cancelled) throw new Error("cancelled");
            prog.doneFiles = base + f;
            if (!armed && (prog.doneFiles >= 1000 || Date.now() - t0 > 400)) {
              armed = true;
              prog.active = true;
              ctx.showProgressToast();
            }
            if (armed) ctx.paintProgress(true);
          });
          files += r.files;
          if (withBytes) bytes += r.bytes;
        } catch {}
      }
    } finally {
      prog.counting = false;
      prog.doneFiles = 0;
    }
    return { files, bytes, armed };
  };
  // plugin veto channel: a beforeFileOp hook returning { skip: true } blocks the
  // op before any work. Sync + isolated inside the hook bus.
  const vetoedByPlugin = (op: string, paths: string[], dest?: string): boolean =>
    checkPluginVeto(sharedPluginHooks(), ctx.notify, op, paths, dest);

  // fire-and-forget callers (wiring `void` sites, ui-rename, dnd) must never
  // see an unhandled rejection: promptConflict/preScan/readdir can all throw
  // above the per-file handlers, and the crash handler would log them with no
  // toast — a silent failure. Every queued op funnels through here so the
  // returned promise never rejects: unexpected throws log + toast + repaint.
  const guardOp = async (noun: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      ctx.log(`${noun} failed: ${fsErrText(err)}`);
      ctx.notify(`${noun} failed (${fsErrText(err)})`, noun.toLowerCase(), "error");
      try {
        ctx.renderAll();
      } catch {}
    }
  };

  // Trash/files (or anything under it) is not a paste/move target: files
  // landing there without .trashinfo are unrestorable. Trashing goes through
  // trashPaths; drag-restore onto real places stays allowed (dest-based, not
  // view-based, so it never blocks legitimate outs). Subtree check lives in
  // ./fsutil (isInTrashFiles) next to the other Trash path semantics.

  // stash the replace victim in the trash so ctrl+z can bring it back.
  // Shared by runTransfer collisions and performRename collisions (same 13
  // lines twice before). Re-checks existence first — the target may have
  // vanished while the conflict prompt was up. Returns true when an undo
  // unit was recorded; appends the journal mirror to dUnits alongside.
  const stashVictim: FileOpsCtx["stashVictim"] =
    ctx.stashVictim ??
    (async (victimDest, units, dUnits, onStashFailed) => {
      try {
        if (!pathOccupied(victimDest)) return false;
        const trashLoc = await xdgTrashMove(victimDest, platform);
        units.push(async () => {
          await safeRestoreMove(trashLoc, victimDest);
          await rmTrashInfoForPath(trashLoc, ctx.log, platform);
        });
        dUnits.push({ op: "restore-move", from: trashLoc, to: victimDest });
        dUnits.push({ op: "rm-trashinfo", name: path.basename(trashLoc), path: trashLoc });
        return true;
      } catch (err) {
        onStashFailed(err);
        return false;
      }
    });

  // wire the copy engine (./transfer) to the live progress state
  const transferSink = makeTransferSink(prog, ctx);
  const copyTreeProgressWired = (src: string, dest: string): Promise<FileId | null> =>
    copyTreeProgress(src, dest, transferSink);
  const crossDeviceFn = ctx.crossDevice ?? fsCrossDevice;
  const isCrossDevice = (a: string, b: string): boolean => crossDeviceFn(a, b);
  const removeTree = ctx.removeTree ?? ((p: string) => rm(p, { recursive: true }));
  const sudoExec = ctx.sudoExec ?? defaultSudoExec;

  // sudo retry lane (sudoCopy/sudoMove/sudoStashVictim) lives in
  // ./sudo-move; the exec seam stays ctx.sudoExec (defaulted above).
  const { sudoFileIdOf, sudoCopy, sudoMove, sudoRemove, sudoStashVictim } = makeSudoMove({
    sudoExec,
    platform,
    log: ctx.log,
    ensureSudo: ctx.ensureSudo,
  });

  // is this file still the copy WE made? Undo/cleanup must never touch a
  // target that was replaced since (a stranger's file). A sudo-path copy has no
  // readable inode for us, so it takes a sudo stat — only behind a gate that
  // already authenticated.
  const isStillOurCopy = async (a: TransferAttempt, sudoPassed: boolean): Promise<boolean> => {
    if (!a.copyId) return false;
    if (fileIdMatches(a.copyId, a.target)) return true;
    if (!sudoPassed) return false;
    const current = await sudoFileIdOf(a.target).catch(() => null);
    return (
      !!current &&
      current.dev === a.copyId.dev &&
      current.ino === a.copyId.ino &&
      (a.copyId.born === undefined || current.born === a.copyId.born)
    );
  };

  // replace-collision decision (skip/keepBoth/replace-stash), one home for
  // transfer, rename, extract and compress. Rename never consults a lingering
  // batch policy: a single target has no "…all" row.
  const collisionDeps: CollisionDeps = {
    policy: () => conflict.policy(),
    promptConflict: (destPath, remaining) => conflict.promptConflict(destPath, remaining),
    stashVictim,
    sudoStashVictim,
    log: ctx.log,
  };
  const collision = makeCollision(collisionDeps);
  const renameCollision = makeCollision({ ...collisionDeps, policy: () => null });
  // one memoized password gate per op label (elevate.makeSudoGate)
  const sudoGate = (label: string) => makeSudoGate(ctx.ensureSudo, label);

  // archive orchestration (extract/compress) lives in ./archive-ops: staging,
  // containment sweep, conflict/undo/progress. Same deps the transfer path uses.
  const archiveOps = makeArchiveOps({
    ctx,
    platform,
    queue,
    guardOp,
    vetoedByPlugin,
    preScan,
    finishOpSummary,
    collision,
    sudoGate,
  });

  // every destructive-but-reversible file op funnels through here so overrides
  // are asked once and undo covers the whole batch. Serialized through the
  // shared op queue so concurrent pastes/moves/trashes never interleave.
  // Crash semantics: each file lands via tmp+rename (no half-visible dest);
  // a multi-file batch is per-file atomic, not batch-atomic — completed files
  // stay undoable via the pushed batch.
  const runTransfer = (
    op: "copy" | "move",
    destDir: string,
    srcs: string[],
    label: string,
    veto = true,
  ): Promise<void> => {
    // plugin veto BEFORE enqueue (and before any caller side effects — paste
    // clears its clipboard only after this returns false)
    if (veto && vetoedByPlugin(op, srcs, destDir)) return Promise.resolve();
    return queue.enqueue(() =>
      guardOp(op === "copy" ? "Copy" : "Move", () => runTransferInner(op, destDir, srcs, label)),
    );
  };
  const runTransferInner = async (
    op: "copy" | "move",
    destDir: string,
    srcs: string[],
    label: string,
  ): Promise<void> => {
    conflict.resetPolicy();
    // self-drops filter everything out upstream (moveInto) — landing here
    // with nothing to do would report a confusing "Moved 0 items"
    if (!srcs.length) {
      ctx.notify(op === "copy" ? "Nothing to copy" : "Nothing to move", op, "info");
      return;
    }
    // best-effort sweep of crashed-transfer orphans (<dest>.tfm-part-*) and
    // crashed-extract staging (`.tfm-extract-*`) so a SIGKILL during the last
    // run doesn't pile up tmp dirs in the dest dir. The serial op queue only
    // serializes THIS process, so a temp tree whose pid is still alive may be a
    // live op of another tfm instance in the same dir — sweeping it would
    // destroy data mid-copy. Sweep only this process's own debris and dead
    // pids' leftovers.
    try {
      const kids = await readdir(destDir).catch(() => [] as string[]);
      for (const k of kids) {
        // anchor to the exact temp-name shape (<name>.tfm-part-<pid>-<rand8>
        // and .tfm-extract-<pid>-<rand8>) — a substring match silently
        // deleted real user files like notes.tfm-part-2.md. The extract
        // shape lives in fsutil next to its name (one home per shape); a
        // KEPT stage (`.tfm-extract-kept-*`) does NOT match it, so the data
        // a failed landing kept survives this sweep.
        if (/\.tfm-part-\d+-[0-9a-z]{8}$/.test(k) || isCrashedExtractStage(k)) {
          const owner = tempOwnerPid(k);
          if (owner !== null && owner !== process.pid && pidAlive(owner)) continue;
          try {
            await rm(path.join(destDir, k), { recursive: true, force: true });
          } catch (err) {
            swallow("crash orphan sweep", err);
          }
        }
      }
    } catch (err) {
      swallow("crash orphan sweep scan", err);
    }
    const units: UndoUnit[] = [];
    const redos: UndoUnit[] = [];
    // journal mirror of units/redos as fs-step data (persisted when
    // [ui] persist-undo is on; closures alone can't cross a restart)
    const dUnits: UndoStep[] = [];
    const dRedos: UndoStep[] = [];
    let ok = 0,
      skipped = 0,
      replaced = 0,
      failed = 0,
      gone = 0,
      selfDrop = 0;
    const failWhy = new Set<string>();
    const total = srcs.length;
    // one password prompt per batch, not per file; usedSudo marks the toast
    // hint: set ONLY when a sudo success lands undo units (gate passes for
    // cleanup-only paths must not qualify later unprivileged successes).
    // sudoPassed mirrors "the gate authenticated at least once" — stillOurCopy
    // only trusts a sudo stat probe behind it.
    const gate = sudoGate(label);
    let sudoPassed = false;
    let usedSudo = false;
    const needSudo = async (): Promise<boolean> => {
      const ok = await gate();
      if (ok) sudoPassed = true;
      return ok;
    };
    // moves across a filesystem boundary go through the copy engine too
    // (rename can't cross devices) — those need the same pre-scan + toast
    // copies get, or a big cross-device move sits there silently for minutes.
    // Same-device moves skip the toast deliberately: they are O(1) renames,
    // so even a thousand files finish before a toast would matter.
    // Stale toast flags must never outlive the transfer that set them: the ✕
    // button sets cancelled=true and only toast-bearing transfers used to
    // reset it, so every later plain move broke on iteration 1 ("Moved 0
    // items") until some progress transfer happened to run. Reset always.
    prog.paused = false;
    prog.cancelled = false;
    prog.doneFiles = 0;
    prog.bytes = 0;
    const withProgress = op === "copy" || srcs.some((s) => isCrossDevice(s, destDir));
    if (withProgress) {
      prog.verb = op === "copy" ? "copying" : "moving";
      const r = await preScan(srcs, true);
      prog.totalFiles = r.files || Math.max(1, total);
      prog.totalBytes = r.bytes;
      if (r.armed || shouldToast(prog.totalBytes, prog.totalFiles)) {
        prog.active = true;
        ctx.showProgressToast();
        ctx.paintProgress(true);
      }
    }
    // Privilege recovery for ONE failed file: the gate already authenticated
    // (caller), so retry the same end-state via sudo. Cross-device moves retry
    // as sudo cp + sudo rm (rename can't cross devices), keeping the
    // partial-removal accounting — a landed copy whose source could not be
    // removed is the only complete data and must never be recopied or cleared.
    const recoverPrivileged = async (
      a: TransferAttempt,
      record: () => void,
    ): Promise<{ recovered: boolean; failure: unknown }> => {
      try {
        if (a.sourceRemovalFailed) {
          // NEVER touch `target` here: the source is partially deleted and
          // `target` is the only complete copy (an rm+recopy of it destroys
          // the files the failed rm already removed).
          if (!(await isStillOurCopy(a, true)))
            throw new SourceRemovalFailedError(a.target, new Error("copy destination changed"));
          try {
            await sudoRemove(a.src);
          } catch (rmErr) {
            throw new SourceRemovalFailedError(a.target, rmErr);
          }
        } else if (op === "copy" || isCrossDevice(a.src, destDir)) {
          const occupied = await lstat(a.target).then(
            () => true,
            (statErr: unknown) => {
              if (["ENOENT", "EACCES", "EPERM"].includes(errCode(statErr) ?? "")) return false;
              throw statErr;
            },
          );
          if (occupied) throw new AlreadyExistsError(path.basename(a.target));
          a.copyId = await sudoCopy(a.src, a.target);
          a.copiedHere = true;
          if (!(await isStillOurCopy(a, true))) throw new Error("copy destination changed");
          if (op === "move") {
            if (prog.cancelled) throw new Error("cancelled");
            try {
              await sudoRemove(a.src);
            } catch (rmErr) {
              a.copiedHere = false;
              throw new SourceRemovalFailedError(a.target, rmErr);
            }
          }
        } else await sudoMove(a.src, a.target);
        record();
        return { recovered: true, failure: null };
      } catch (failure) {
        return { recovered: false, failure };
      }
    };

    // A copy that landed but whose op then failed is a half-visible duplicate:
    // remove it, sudo-retrying once — but only while it is provably ours (never
    // the replace victim, never a file a stranger wrote since).
    const cleanupHalfCopy = async (a: TransferAttempt): Promise<void> => {
      if (!a.copiedHere || !(await isStillOurCopy(a, sudoPassed))) return;
      try {
        await rm(a.target, { recursive: true });
      } catch (cleanup) {
        ctx.log(`half-copy cleanup failed ${a.target}: ${fsErrText(cleanup)}`);
        if (isPrivilegeError(cleanup) && (await needSudo()) && (await isStillOurCopy(a, true))) {
          try {
            await sudoRemove(a.target);
          } catch (sudoCleanup) {
            ctx.log(`half-copy sudo cleanup failed ${a.target}: ${fsErrText(sudoCleanup)}`);
          }
        }
      }
    };

    let cancelled = false;
    try {
      for (const src of srcs) {
        if (cancelled || prog.cancelled) {
          cancelled = true;
          break;
        }
        await ctx.pauseGate();
        if (prog.cancelled) {
          cancelled = true;
          break;
        }
        // preflight is inherently racy (TOCTOU: external delete/replace can
        // land between check and act) — so this is only a fast-path hint for
        // a clear message; every op below still catches ENOENT and reports
        // "source gone" / "FAILED" instead of crashing
        if (!pathOccupied(src)) {
          gone++;
          skipped++;
          continue;
        }
        // pasting a folder into itself / into its own subtree would copy it
        // inside a destination that grows as we copy — unbounded recursion.
        // moveInto filters this upstream for drops; paste has no ancestor
        // check, so refuse here for BOTH ops.
        if (isReallyWithinOrEqual(destDir, src)) {
          selfDrop++;
          continue;
        }
        const base = path.basename(src);
        let target = path.join(destDir, base);
        // compare RESOLVED paths: a non-canonical src (/a/./b) joins to the
        // same file yet fails a raw string compare, so "Replace" would trash
        // the source itself. resolve is LEXICAL, so an existing target also
        // gets the real-identity check: a symlinked dest dir (/tmp ->
        // /private/tmp) names the same file with a different spelling.
        const sameSpot = path.resolve(target) === path.resolve(src) || (pathOccupied(target) && sameEntry(target, src));
        // nautilus semantics: paste-in-place never asks, it just makes "name (copy)"
        if (sameSpot && op === "copy") {
          target = uniqueTarget(destDir, base);
        } else if (sameSpot) {
          skipped++;
          continue;
        } else if (pathOccupied(target)) {
          const done = ok + skipped;
          const c = await collision({
            target,
            dir: destDir,
            base,
            remaining: Math.max(0, total - done - 1),
            units,
            dUnits,
            needSudo,
          });
          if (c.kind === "skip") {
            skipped++;
            continue;
          }
          if (c.kind === "failed") {
            failWhy.add(c.why);
            failed++;
            continue;
          }
          target = c.target;
          if (c.replaced) replaced++;
          if (c.sudo) usedSudo = true;
        }
        // per-file attempt state: the recovery helpers below mutate it, and
        // isStillOurCopy proves an inode is OURS before any cleanup touches it
        const a: TransferAttempt = { src, target, copyId: null, copiedHere: false, sourceRemovalFailed: false };
        const recordSuccess = (): void => {
          const t = a.target,
            s = a.src;
          if (op === "copy") {
            const tid = a.copyId;
            units.push(() => trashIfSameFile(t, tid, ctx.log, platform));
            dUnits.push({ op: "trash", path: t, ...(tid ?? {}) });
            redos.push(async () => {
              // target already there = the redo's end-state; anything else is
              // a real failure and must throw so app/undo tallies it
              if (pathOccupied(t)) return;
              try {
                await copyTreeProgressWired(s, t);
              } catch (err) {
                // a raced occupant is the same desired end-state: silent no-op
                if (pathOccupied(t)) return;
                throw err;
              }
            });
            dRedos.push({ op: "copy-tree-if-missing", src: s, dest: t });
          } else {
            units.push(restoreUnit(t, s));
            dUnits.push({ op: "restore-move", from: t, to: s });
            redos.push(async () => {
              // source gone or target occupied = intentional no-op; a real
              // move failure must throw so the redo summary reports it
              if (!pathOccupied(s) || pathOccupied(t)) return;
              await fsMove(s, t);
            });
            dRedos.push({ op: "rename-if", from: s, to: t });
          }
          ok++;
        };
        try {
          if (op === "copy") {
            a.copyId = await copyTreeProgressWired(a.src, a.target);
            a.copiedHere = true;
            if (!a.copyId || !fileIdMatches(a.copyId, a.target)) throw new Error("copy destination changed");
          } else if (isCrossDevice(a.src, destDir)) {
            a.copyId = await copyTreeProgressWired(a.src, a.target);
            a.copiedHere = true;
            if (!a.copyId || !fileIdMatches(a.copyId, a.target)) throw new Error("copy destination changed");

            // cancel raced the final byte: copy completed but the source must
            // survive a cancelled move — surface as cancelled, drop the copy
            if (prog.cancelled) throw new Error("cancelled");
            try {
              await removeTree(a.src);
            } catch (err) {
              // source is partially deleted; the copy in `target` is now the
              // ONLY complete data — clearing it (the half-copy cleanup below)
              // would lose everything. Keep it and report loudly. The sudo
              // retry is told to retry ONLY the removal (sourceRemovalFailed).
              a.copiedHere = false;
              a.sourceRemovalFailed = true;
              throw new SourceRemovalFailedError(a.target, err);
            }
          } else {
            // re-check immediately before the rename: a create can land
            // between the conflict decision and here, and rename() silently
            // overwrites on POSIX. Fail loudly instead of clobbering it.
            if (pathOccupied(a.target)) throw new AlreadyExistsError(path.basename(a.target));
            await fsMove(a.src, a.target);
          }
          recordSuccess();
        } catch (err) {
          let failure: unknown = err;
          if (!prog.cancelled && isPrivilegeError(err) && (await needSudo())) {
            // ✕ landed while the password prompt was up: abort, don't exec
            if (prog.cancelled) failure = new Error("cancelled");
            else {
              const r = await recoverPrivileged(a, recordSuccess);
              if (r.recovered) {
                usedSudo = true;
                continue;
              }
              failure = r.failure;
            }
          }
          await cleanupHalfCopy(a);
          if (prog.cancelled) {
            cancelled = true;
            break;
          }
          failed++;
          failWhy.add(fsErrText(failure));
        }
      }
    } finally {
      prog.active = false;
    }
    // a fully-failed batch carries no units — pushing it pollutes the undo
    // stack with a redoable no-op ("Undid: rename 0 items"); stashed victims
    // still count (their restore unit is in units even when the op failed)
    if (units.length) ctx.pushUndoBatch(label, units, redos, { units: dUnits, redos: dRedos });
    ctx.renderAll();
    const verb = op === "copy" ? "Copied" : "Moved";
    const opNoun = op === "copy" ? "Copy" : "Move";
    // the outcome surfaces once, as a leveled toast (the status bar is
    // selection info only). The destination folds into the verb phrase
    // ("Copied 2 items to ~/Docs"), never after the undo hint.
    const landed = !cancelled && !failed && ok + replaced > 0;
    // ~ only for paths INSIDE home: a plain replace printed `~/../../tmp` for
    // every destination outside it
    const homeRel = path.relative(ctx.home, destDir);
    const destLabel = isWithinOrEqual(destDir, ctx.home) && !homeRel.startsWith("..") ? `~/${homeRel || ""}` : destDir;
    const destTail = landed ? ` to ${destLabel}` : "";
    const bits = [`${verb} ${ok} item${ok === 1 ? "" : "s"}${destTail}`];
    if (replaced) bits.push(`${replaced} replaced`);
    if (skipped) bits.push(`${skipped} skipped`);
    if (gone) bits.push(`${gone} source gone`);
    if (selfDrop) bits.push(`${selfDrop} folder into itself`);
    if (failed) bits.push(failSuffix(failed, failWhy));
    if (ok || replaced) bits.push(usedSudo ? "ctrl+z to undo (may need permission)" : "ctrl+z to undo");
    const msg = bits.join(" · ");
    // macOS xattrs for every landed node streamed onto the background lane
    // (transfer) so per-file progress never waited on an xattr spawn. Drain it
    // ONCE here — the completion boundary of the whole op — so the promise the
    // UI awaits for "copy finished" resolves only after the lane settles, and
    // the success report below implies the metadata is written. The serial op
    // slot is still held, so the quit busy-guard keeps refusing until then.
    // awaitXattrQueue resolves on an empty lane and the lane swallows op
    // failures; the wrap guarantees this never throws into the copy result.
    try {
      await awaitXattrQueue();
    } catch {}
    // always surface the outcome — success, failure, or cancel
    finishOpSummary(op, opNoun, `${verb} ${ok}`, msg, [...srcs], destDir, cancelled, failed);
  };

  // rename with nautilus-style collision handling: rename() would otherwise
  // silently overwrite the existing file. Queued like every other destructive
  // op: a rename interleaved with a transfer/trash/undo on the same paths
  // corrupts both, and an unqueued rename is invisible to the quit/restart
  // busy guard (half a bulk batch with no undo entry on teardown).
  const performRename = (p: string, v: string): Promise<void> => {
    const dest = path.join(path.dirname(p), v);
    if (path.resolve(dest) === path.resolve(p)) {
      ctx.notify("Name unchanged", "rename", "info");
      ctx.renderAll();
      return Promise.resolve();
    }
    if (vetoedByPlugin("rename", [p], dest)) return Promise.resolve();
    return queue.enqueue(() => guardOp("Rename", () => performRenameInner(p, dest)));
  };

  const performRenameInner = async (p: string, dest: string): Promise<void> => {
    let finalDest = dest;
    const units: UndoUnit[] = [];
    const redos: UndoUnit[] = [];
    const dUnits: UndoStep[] = [];
    const dRedos: UndoStep[] = [];
    // one password gate per rename (stash + main share it — two prompts for
    // one rename is the UX bug this memo avoids)
    const needRenameSudo = sudoGate(`rename ${path.basename(p)}`);
    let renameUsedSudo = false;
    // case-only rename on a case-insensitive FS: `Foo` resolves to `foo`, so
    // pathOccupied(finalDest) is true but the target IS the source. The
    // conflict/stash path would prompt a bogus collision, and "replace" would
    // trash the source — rename straight through instead.
    if (pathOccupied(finalDest) && !sameFile(p, finalDest)) {
      // single target: the bulk policy row never shows (promptConflict only
      // offers "…all" when remaining > 0), so there is no policy to reset —
      // and a lingering batch policy must not decide a rename
      const c = await renameCollision({
        target: finalDest,
        dir: path.dirname(finalDest),
        base: path.basename(finalDest),
        remaining: 0,
        units,
        dUnits,
        needSudo: needRenameSudo,
      });
      if (c.kind === "skip") return;
      if (c.kind === "failed") {
        ctx.notify("Replace failed — existing file kept", "rename failed", "error");
        ctx.renderAll();
        return;
      }
      finalDest = c.target;
      if (c.sudo) renameUsedSudo = true;
    }
    let renameFailed: string | null = null;
    const pushRenameUnits = (): void => {
      units.push(restoreUnit(finalDest, p));
      dUnits.push({ op: "rename", from: finalDest, to: p });
      redos.push(async () => {
        // missing source / occupied target = intentional no-op; a real rename
        // failure must throw so the redo summary reports it
        if (!pathOccupied(p) || pathOccupied(finalDest)) return;
        await fsRename(p, finalDest);
      });
      dRedos.push({ op: "rename-if", from: p, to: finalDest });
    };
    try {
      await fsRename(p, finalDest);
      pushRenameUnits();
    } catch (err) {
      // privilege failure → password gate, then sudo mv; undo shape unchanged
      // (but still unprivileged — qualify the hint below)
      let failure: unknown = err;
      if (isPrivilegeError(err) && (await needRenameSudo())) {
        // the gate prompts (a concurrent create can land meanwhile) and
        // sudo mv has no no-clobber flag — re-check so a raced occupant is
        // never silently overwritten
        if (pathOccupied(finalDest) && !sameFile(p, finalDest)) {
          failure = new AlreadyExistsError(path.basename(finalDest));
        } else {
          try {
            await sudoMove(p, finalDest);
            pushRenameUnits();
            renameUsedSudo = true;
            failure = null;
          } catch (sudoErr) {
            failure = sudoErr;
          }
        }
      }
      if (failure) {
        renameFailed = fsErrText(failure);
        ctx.log(`rename failed ${p} → ${finalDest}: ${renameFailed}`);
      }
    }
    // the stash's restore unit must survive a failed rename too — otherwise the
    // stashed victim sits in the trash with no undo entry (the batch was pushed
    // inside the try before)
    if (units.length) {
      ctx.pushUndoBatch(`rename ${path.basename(p)} → ${path.basename(finalDest)}`, units, redos, {
        units: dUnits,
        redos: dRedos,
      });
    }
    ctx.renderAll();
    if (renameFailed) {
      ctx.notify(`Rename failed (${renameFailed})`, "rename failed", "error");
      try {
        ctx.onFileOp?.("rename", [p], finalDest, { cancelled: false, failed: 1 });
      } catch {}
    } else {
      // the arrow names both ends so multi-tab renames stay clear
      const renameHint = renameUsedSudo ? "ctrl+z to undo (may need permission)" : "ctrl+z to undo";
      ctx.notify(`Renamed ${path.basename(p)} → ${path.basename(finalDest)} · ${renameHint}`, "rename", "success");
      try {
        ctx.onFileOp?.("rename", [p], finalDest, { cancelled: false, failed: 0 });
      } catch {}
    }
  };

  // bulk rename: pairs come from the planner in ./bulk-rename (no collisions,
  // no swaps), so plain sequential renames are safe and the whole batch is ONE
  // undo step. A vanished source or fs error counts per pair; the rest land.
  // Queued for the same reason as performRename (busy-guard visibility).
  const performBulkRename = (pairs: Array<{ from: string; to: string }>): Promise<void> => {
    if (!pairs.length) {
      ctx.notify("Nothing to rename", "rename", "info");
      return Promise.resolve();
    }
    if (
      vetoedByPlugin(
        "rename",
        pairs.map((x) => x.from),
      )
    )
      return Promise.resolve();
    return queue.enqueue(() => guardOp("Rename", () => performBulkRenameInner(pairs)));
  };

  const performBulkRenameInner = async (pairs: Array<{ from: string; to: string }>): Promise<void> => {
    const units: UndoUnit[] = [];
    const redos: UndoUnit[] = [];
    const dUnits: UndoStep[] = [];
    const dRedos: UndoStep[] = [];
    let ok = 0;
    let failed = 0;
    const failWhy = new Set<string>();
    const needBulkSudo = sudoGate("bulk rename");
    let bulkUsedSudo = false;
    for (const { from, to } of pairs) {
      const recordBulk = (): void => {
        units.push(restoreUnit(to, from));
        dUnits.push({ op: "rename", from: to, to: from });
        redos.push(async () => {
          // missing source / occupied target = intentional no-op; a real
          // rename failure must throw so the redo summary reports it
          if (!pathOccupied(from) || pathOccupied(to)) return;
          await fsRename(from, to);
        });
        dRedos.push({ op: "rename-if", from, to });
        ok++;
      };
      try {
        if (!pathOccupied(from)) {
          failed++;
          failWhy.add("source gone");
          continue;
        }
        // plan-time collision check is inherently racy (TOCTOU: an external
        // create — or an earlier pair's target — can land between plan and
        // apply) — re-check here so fsRename never silently overwrites
        // a target that resolves to the SOURCE is not a collision (case-only
        // rename on a case-insensitive FS: exists(to) is true because it IS from)
        if (pathOccupied(to) && !sameFile(from, to)) {
          failed++;
          failWhy.add(`already exists: ${to}`);
          continue;
        }
        await fsRename(from, to);
        recordBulk();
      } catch (err) {
        let failure: unknown = err;
        if (isPrivilegeError(err)) {
          const sudoOk = await needBulkSudo();
          // sudo mv has no no-clobber flag and the gate prompts (a concurrent
          // create can land meanwhile) — re-check so a raced occupant is
          // never silently overwritten
          if (sudoOk && pathOccupied(to) && !sameFile(from, to)) {
            failure = new AlreadyExistsError(path.basename(to));
          } else if (sudoOk) {
            try {
              await sudoMove(from, to);
              bulkUsedSudo = true;
              recordBulk();
              continue;
            } catch (sudoErr) {
              failure = sudoErr;
            }
          }
        }
        failed++;
        failWhy.add(fsErrText(failure));
      }
    }
    if (units.length)
      ctx.pushUndoBatch(`rename ${ok} item${ok === 1 ? "" : "s"}`, units, redos, { units: dUnits, redos: dRedos });
    ctx.renderAll();
    const bits = [`Renamed ${ok} item${ok === 1 ? "" : "s"}`];
    if (failed) bits.push(failSuffix(failed, failWhy));
    if (ok) bits.push(bulkUsedSudo ? "ctrl+z to undo (may need permission)" : "ctrl+z to undo");
    const msg = bits.join(" · ");
    ctx.notify(msg, failed ? "rename failed" : "rename", failed ? "error" : "success");
    try {
      ctx.onFileOp?.(
        "rename",
        pairs.map((p) => p.from),
        undefined,
        { cancelled: false, failed },
      );
    } catch {}
  };

  // duplicate = copy in place: runTransfer's same-path branch makes
  // "name (copy)" without a conflict prompt. A cross-directory selection
  // (search results, recent view) groups by parent so each copy lands next to
  // its source instead of flattening into one dir. One undo batch per dir.
  //
  // Re-entry guard: a spammed ctrl+d (terminal autorepeat) used to start one
  // batch per keypress — each a real copy + renderAll + notify — and the
  // native renderer OOMs on the flood (crash log: "Failed to create
  // SyntaxStyle" → console overlay alloc fails → exit). Ignore while running.
  let duplicating = false;
  const duplicate = async (paths: string[]): Promise<void> => {
    if (duplicating) return;
    if (vetoedByPlugin("duplicate", paths)) return;
    duplicating = true;
    try {
      const byDir = new Map<string, string[]>();
      for (const p of paths) {
        const d = path.dirname(p);
        const group = byDir.get(d);
        if (group) group.push(p);
        else byDir.set(d, [p]);
      }
      for (const [dir, group] of byDir) {
        // veto=false: duplicate already ran the "duplicate" hook above; the
        // inner copy must not re-fire a copy hook per destination dir
        await runTransfer("copy", dir, group, `duplicate ${group.length} item${group.length === 1 ? "" : "s"}`, false);
      }
    } finally {
      duplicating = false;
    }
  };

  // internal clipboard (pending cut/copy + paste/moveInto) lives in
  // ./fileops-clipboard; state stays behind the factory's live read below.
  const clipboardOps = makeFileOpsClipboard({
    log: ctx.log,
    notify: ctx.notify,
    refreshCutVisuals: ctx.refreshCutVisuals,
    vetoedByPlugin,
    runTransfer,
  });

  return {
    runTransfer,
    performRename,
    performBulkRename,
    duplicate,
    // thin delegates — archive orchestration lives in ./archive-ops
    extractArchive: archiveOps.extractArchive,
    compressPaths: archiveOps.compressPaths,
    // the same progress sink transfers report into — the trash wiring drives
    // deleteForever through it so deletes get the toast + cancel for free
    progressSink: transferSink,
    setClipboard: clipboardOps.setClipboard,
    pasteSmart: clipboardOps.pasteSmart,
    moveInto: clipboardOps.moveInto,
    // live read — index/menus need the current clipboard without owning it
    clipboard: clipboardOps.getClipboard,
  };
};
