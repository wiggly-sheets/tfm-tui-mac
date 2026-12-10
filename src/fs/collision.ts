// --- Replace-collision decision: the skip / keepBoth / replace prompt shared
// by transfer, rename, extract and compress. One home for the policy so the
// four flows cannot drift again: a FAILED stash always aborts the overwrite
// (the victim is the only copy left otherwise), with one sudo retry for a
// privileged victim. ---
import { fsErrText, uniqueTarget } from "./fsutil";
import { isPrivilegeError } from "./elevate";
import type { ConflictChoice } from "../lib/file-op-types";
import type { UndoStep, UndoUnit } from "../app/undo";

// stash the existing target in the trash; real impl records the restore undo
// unit, tests force a failure through onStashFailed
export type StashVictimFn = (
  victimDest: string,
  units: UndoUnit[],
  dUnits: UndoStep[],
  onStashFailed: (err: unknown) => void,
) => Promise<boolean>;

export type CollisionDeps = {
  policy(): ConflictChoice | null;
  promptConflict(destPath: string, remaining: number): Promise<ConflictChoice>;
  stashVictim: StashVictimFn;
  // privilege retry for a victim the unprivileged stash could not move
  sudoStashVictim(victim: string, units: UndoUnit[], dUnits: UndoStep[]): Promise<boolean>;
  log(msg: string): void;
};

export type CollisionRequest = {
  target: string;
  dir: string;
  base: string;
  // remaining items in the batch (drives the "…all" policy row)
  remaining: number;
  units: UndoUnit[];
  dUnits: UndoStep[];
  // one password gate per op (memoized by the caller via makeSudoGate)
  needSudo(): Promise<boolean>;
  // collision-free sibling name for keepBoth (compress is ext-aware)
  unique?(dir: string, base: string): string;
};

export type CollisionOutcome =
  | { kind: "skip" }
  | { kind: "proceed"; target: string; replaced: boolean; sudo: boolean }
  | { kind: "failed"; why: string };

export type ResolveCollision = (req: CollisionRequest) => Promise<CollisionOutcome>;

export const makeCollision =
  (deps: CollisionDeps): ResolveCollision =>
  async (req) => {
    const choice = deps.policy() ?? (await deps.promptConflict(req.target, req.remaining));
    if (choice === "skip") return { kind: "skip" };
    const unique = req.unique ?? uniqueTarget;
    if (choice === "keepBoth")
      return { kind: "proceed", target: unique(req.dir, req.base), replaced: false, sudo: false };
    let stashErr: unknown = null;
    const stashed = await deps.stashVictim(req.target, req.units, req.dUnits, (err) => {
      stashErr = err;
      deps.log(`replace stash failed ${req.target}: ${fsErrText(err)} — original kept`);
    });
    // a failed stash must abort the overwrite, not proceed without undo (the
    // victim would be destroyed for good) — but a privileged victim gets one
    // sudo retry first: the normal stash runs before any gate
    if (!stashed) {
      const sudoStashed =
        isPrivilegeError(stashErr) &&
        (await req.needSudo()) &&
        (await deps.sudoStashVictim(req.target, req.units, req.dUnits));
      if (!sudoStashed) return { kind: "failed", why: fsErrText(stashErr) };
      return { kind: "proceed", target: req.target, replaced: true, sudo: true };
    }
    return { kind: "proceed", target: req.target, replaced: true, sudo: false };
  };
