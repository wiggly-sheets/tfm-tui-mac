// --- Transfer vocabulary shared by the fs engine and the ui driving it: the
// overwrite-conflict answer and the live progress record the transfer sink
// reports into. Pure data shapes in a leaf so fs/ never imports ui/ (the
// import graph stays acyclic — imports.test.ts). ui/ui-dialogs and
// ui/ui-progress re-export both names for their existing importers.

import type { ReadStream } from "node:fs";

export type ConflictChoice = "replace" | "keepBoth" | "skip";

// one clipboard/drag payload member: a path plus whether it is a directory.
// Lives here (a leaf) so fs and dnd never import it through ui (grid-input).
export type ClipItem = { path: string; isDir: boolean };

export type ProgressState = {
  active: boolean;
  verb: string;
  doneFiles: number;
  totalFiles: number;
  bytes: number;
  totalBytes: number;
  paused: boolean;
  cancelled: boolean;
  // pre-scan "counting" mode: totals are still unknown, so paintProgress shows
  // an indeterminate `counting N files…` (nautilus' "Preparing" counter)
  counting?: boolean;
  currentRs: ReadStream | null;
  toastUp: boolean;
  // external-process controls (archive tools): cancel/pause hooks the toast
  // buttons invoke when no ReadStream is live
  processCancel?: (() => void) | null;
  processPause?: (() => void) | null;
};
