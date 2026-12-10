// --- Privileged copy/move/stash helpers, extracted from ./fileops (the
// god-closure): the sudo retry lane for transfer/rename collisions. The
// exec seam stays injected (`sudoExec`); tests fake it exactly as they did
// through FileOpsCtx. ---
import path from "node:path";
import { existsSync } from "node:fs";
import {
  fileIdMatches,
  fileIdOf,
  fsErrText,
  rmTrashInfoForPath,
  safeRestoreMove,
  tmpName,
  trashDir,
  trashInfoPathForTrashFile,
  xdgTrashMoveToRoot,
  type FileId,
  type TrashMoveOutcome,
} from "./fsutil";
import {
  isPrivilegeError,
  makeSudoGate,
  parseSudoStat,
  runSudoTool,
  sudoCpArgv,
  sudoMvArgv,
  sudoMvNoClobberArgv,
  sudoRmArgv,
  sudoStatArgv,
  type SudoExecFn,
} from "./elevate";
import { AlreadyExistsError } from "./transfer";
import type { UndoStep, UndoUnit } from "../app/undo";

export type SudoMoveDeps = {
  sudoExec: SudoExecFn;
  platform: string;
  log(msg: string): void;
  ensureSudo?: (opLabel: string) => Promise<boolean>;
};

// sudo retry: one password gate per op (memoized by the caller), then the
// same end-state as the normal path via cp -a / mv so undo units in the
// caller can be reused untouched. Throws the tool's first stderr line on
// failure.
export const makeSudoMove = (deps: SudoMoveDeps) => {
  const { sudoExec, platform } = deps;
  const sudoFileIdOf = async (p: string): Promise<FileId | null> => {
    const r = await sudoExec(sudoStatArgv(p, platform));
    if (r.status !== 0) return null;
    return parseSudoStat(r.stdout?.trim() ?? "", platform);
  };
  const sudoCopy = async (src: string, target: string): Promise<FileId> => {
    const stage = tmpName(target);
    await runSudoTool(sudoExec, ["sudo", "-n", "mkdir", "--", stage]);
    try {
      await runSudoTool(sudoExec, sudoCpArgv(src, stage));
      const staged = path.join(stage, path.basename(src));
      const id = fileIdOf(staged) ?? (await sudoFileIdOf(staged));
      if (!id) throw new Error("cannot identify staged copy");
      await runSudoTool(sudoExec, sudoMvNoClobberArgv(staged, target, platform));
      const remains = await sudoExec(["sudo", "-n", "test", "-e", staged]);
      if (remains.status === 0) throw new AlreadyExistsError(path.basename(target));
      if (remains.status !== 1 || remains.stderr.trim())
        throw new Error(remains.stderr || "cannot verify copy destination");
      const linkRemains = await sudoExec(["sudo", "-n", "test", "-L", staged]);
      if (linkRemains.status === 0) throw new AlreadyExistsError(path.basename(target));
      if (linkRemains.status !== 1 || linkRemains.stderr.trim())
        throw new Error(linkRemains.stderr || "cannot verify copy destination");
      return id;
    } finally {
      try {
        await runSudoTool(sudoExec, sudoRmArgv(stage));
      } catch (err) {
        deps.log(`sudo copy stage cleanup ${stage}: ${fsErrText(err)}`);
      }
    }
  };
  // the sudo-mv seam reports the trash-move OUTCOME: a sudo-mv that lands
  // the file but cannot remove the source is a partial move (the entry is
  // restorable, the source still holds leftovers) — the trash loop names the
  // trash path for it
  const sudoMove = async (src: string, target: string): Promise<TrashMoveOutcome> => {
    await runSudoTool(sudoExec, sudoMvArgv(src, target));
    return { kind: "moved" };
  };
  const sudoRemove = (target: string): Promise<void> => runSudoTool(sudoExec, sudoRmArgv(target));
  // sudo replace-stash: the normal stashVictim runs unprivileged BEFORE any
  // sudo retry, so a privileged victim would abort the op as "Replace failed"
  // without ever reaching the gate. Same claim/rename/finalize loop as
  // xdgTrashMoveToRoot with sudo-mv (one loop in fsutil, not a near-clone) —
  // any failure returns false (the caller aborts that iteration).
  //
  // The pushed undo unit is sudo-aware: a sudo-moved victim is root-owned in
  // the user's trash, so the unprivileged restore fails EACCES — retry
  // privileged behind one gate instead of stranding the victim (the failure
  // mode trash/restore refuse to create by never escalating). Journal replay
  // stays best-effort unprivileged (the persisted steps carry no privilege),
  // covered by the "(may need permission)" hint.
  const sudoStashVictim = async (victimDest: string, units: UndoUnit[], dUnits: UndoStep[]): Promise<boolean> => {
    try {
      const trashLoc = await xdgTrashMoveToRoot(victimDest, trashDir(platform), sudoMove);
      const tid = fileIdOf(trashLoc);
      units.push(async () => {
        if (!existsSync(trashLoc)) return;
        if (tid && !fileIdMatches(tid, trashLoc)) {
          deps.log(`undo replace ${victimDest}: trashed copy changed, skipped`);
          return;
        }
        const gate = makeSudoGate(deps.ensureSudo, "undo replace");
        let gated = false;
        try {
          await safeRestoreMove(trashLoc, victimDest);
        } catch (err) {
          if (!isPrivilegeError(err) || !(await gate())) throw err;
          gated = true;
          await sudoMove(trashLoc, victimDest);
        }
        await rmTrashInfoForPath(trashLoc, deps.log, platform);
        const infoPath = trashInfoPathForTrashFile(trashLoc, platform);
        // cosmetic cleanup only: never prompt for a password just for a
        // sidecar — escalate only when the gate already passed above
        if (infoPath && existsSync(infoPath) && gated) {
          try {
            await sudoRemove(infoPath);
          } catch (infoErr) {
            deps.log(`undo replace sidecar cleanup ${infoPath}: ${fsErrText(infoErr)}`);
          }
        }
      });
      dUnits.push({ op: "restore-move", from: trashLoc, to: victimDest });
      dUnits.push({ op: "rm-trashinfo", name: path.basename(trashLoc), path: trashLoc });
      return true;
    } catch {
      return false;
    }
  };
  return { sudoFileIdOf, sudoCopy, sudoMove, sudoRemove, sudoStashVictim };
};
