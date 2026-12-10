// --- The file-ops factory context, split from ./fileops so ./archive-ops
// can name it without importing the factory itself (acyclic import graph —
// imports.test.ts). ./fileops re-exports the name for its importers.

import type { ArchiveFormat, ArchiveRun, WhichFn } from "./archive";
import type { SudoExecFn } from "./elevate";
import type { ConflictChoice, ProgressState } from "../lib/file-op-types";
import type { NotifyLevel } from "../lib/notify-level";
import type { UndoJournalData, UndoStep, UndoUnit } from "../app/undo";

export type FileOpsCtx = {
  conflict: {
    resetPolicy(): void;
    policy(): ConflictChoice | null;
    promptConflict(destPath: string, remaining: number): Promise<ConflictChoice>;
  };
  // live progress state — the transfer sink reports into it (stable object ref)
  prog: ProgressState;
  paintProgress(full?: boolean): void;
  showProgressToast(): void;
  finishProgressToast(msg: string): void;
  pauseGate(): Promise<void>;
  pushUndoBatch(label: string, units: UndoUnit[], redos: UndoUnit[], data?: UndoJournalData): void;
  renderAll(): void;
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  home: string;
  // cut-tile dimming repaint (tile visuals live in ./selection)
  refreshCutVisuals(): void;
  // injectable for tests — real impl lstats st.dev (fsutil)
  crossDevice?(a: string, b: string): boolean;
  // injectable source-removal for cross-device moves (tests force a partial
  // rm failure); real impl is rm(p, { recursive: true })
  removeTree?(p: string): Promise<void>;
  // injectable stash (tests force a failed replace-stash); real impl moves
  // the victim to trash via xdgTrashMove
  stashVictim?: (
    victimDest: string,
    units: UndoUnit[],
    dUnits: UndoStep[],
    onStashFailed: (err: unknown) => void,
  ) => Promise<boolean>;
  // archive engine seam (tests inject; default = src/fs/archive, which spawns
  // native tools when present and falls back to the in-process engine
  // otherwise — see selectArchiveLane)
  runArchive?: ArchiveRun;
  listArchive?: (fmt: ArchiveFormat, file: string) => Promise<number>;
  // tool probe for archive lane selection (tests force the fallback with
  // () => null); defaults to the real PATH probe
  archiveWhich?: WhichFn;
  // sudo escalation seams (wiring injects the prompt-backed impl; tests fake):
  // ensureSudo prompts for the password (cached-timestamp-first) once per op,
  // sudoExec runs one sudo argv and reports its exit (default = runSudo)
  ensureSudo?: (opLabel: string) => Promise<boolean>;
  sudoExec?: SudoExecFn;
  // platform for the trash lane (tests pin "linux" so sandbox trashes
  // stay xdg-style on darwin hosts); required — wiring passes process.platform
  platform: string;
  // /tmp/tfm-dnd.log debug sink
  log(msg: string): void;
  // plugin event fan-out (optional; never throws into the transfer).
  // Always fires on completion — including cancel/failure, with the outcome
  // attached — so plugins can't mistake a cancelled op for a success.
  onFileOp?: (op: string, paths: string[], dest?: string, outcome?: { cancelled: boolean; failed: number }) => void;
};
