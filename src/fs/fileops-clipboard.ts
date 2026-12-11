// --- Internal clipboard ops (cut/copy pending items + paste/moveInto),
// extracted from ./fileops (the god-closure). Distinct from ./clipboard
// (the system-clipboard bridge): this owns the in-process pending state and
// delegates the actual transfer to the caller's runTransfer. ---
import path from "node:path";
import { isInTrashFiles, isReallyWithinOrEqual } from "./fsutil";
import { publishPathsToSystemClipboard, readCopiedFilesFromSystemClipboard } from "./clipboard";
import type { ClipItem } from "../lib/file-op-types";

export type FileOpsClipboardState = { mode: "copy" | "cut"; items: ClipItem[] } | null;

export type FileOpsClipboardDeps = {
  log(msg: string): void;
  notify(msg: string, title?: string, level?: "info" | "success" | "error"): void;
  refreshCutVisuals(): void;
  vetoedByPlugin(op: string, paths: string[], dest?: string): boolean;
  runTransfer(op: "copy" | "move", destDir: string, srcs: string[], label: string, veto?: boolean): Promise<void>;
};

export const makeFileOpsClipboard = (deps: FileOpsClipboardDeps) => {
  // --- internal clipboard (cut/copy pending items) ---
  let clipboard: FileOpsClipboardState = null;

  // tfm publishes x-special/gnome-copied-files (copy|cut header + file://
  // URIs) so Tfm->Nautilus / Tfm->Tfm paste-as-files works (bridge lives in
  // ./clipboard, tested)
  const setClipboard = (mode: "copy" | "cut", items: ClipItem[]): void => {
    // identical re-stage (autorepeat re-cuts/copies the same selection):
    // the op is idempotent, so stay silent instead of stacking a toast per
    // press — a toast is an allocation, a status overwrite was not
    const same =
      clipboard !== null &&
      clipboard.mode === mode &&
      clipboard.items.length === items.length &&
      clipboard.items.every((it, i) => it.path === items[i]?.path);
    clipboard = items.length ? { mode, items } : null;
    if (clipboard) publishPathsToSystemClipboard(mode, items, deps.log);
    // staging, not done — "Copied …" here made paste look already finished
    if (clipboard && !same)
      deps.notify(
        `${mode === "cut" ? "Cut" : "Copy"} ${items.length} item${items.length === 1 ? "" : "s"} · paste to complete`,
        mode,
        "info",
      );
    deps.refreshCutVisuals();
  };

  const doPaste = async (dest: string): Promise<void> => {
    if (!clipboard || clipboard.items.length === 0) return;
    const mode = clipboard.mode === "copy" ? "copy" : "move";
    const srcs = clipboard.items.map((i) => i.path);
    const n = srcs.length;
    // veto BEFORE consuming the clipboard: a blocked paste must leave the
    // pending copy/cut untouched (runTransfer re-checks are skipped below)
    if (deps.vetoedByPlugin(mode, srcs, dest)) return;
    clipboard = null;
    deps.refreshCutVisuals();
    await deps.runTransfer(
      mode,
      dest,
      srcs,
      mode === "copy"
        ? `paste ${n} item${n === 1 ? "" : "s"}`
        : `move ${n} item${n === 1 ? "" : "s"} to ${path.basename(dest) || "/"}`,
      false,
    );
  };

  const pasteSmart = (dest: string): void => {
    if (isInTrashFiles(dest)) {
      deps.notify("Can't paste into Trash", "paste", "error");
      return;
    }
    if (clipboard?.items.length) {
      deps.log(`paste: internal clipboard (${clipboard.items.length} items)`);
      void doPaste(dest);
      return;
    }
    void readCopiedFilesFromSystemClipboard(deps.log).then((res) => {
      if (res) {
        const n = res.paths.length;
        void deps.runTransfer(
          res.op === "move" ? "move" : "copy",
          dest,
          res.paths,
          `paste ${n} item${n === 1 ? "" : "s"} (external)`,
        );
      } else {
        // neither internal nor system clipboard holds files — say so instead
        // of a silent no-op (bare-text clips intentionally don't qualify)
        deps.notify("Nothing to paste", "paste", "info");
      }
    });
  };

  const moveInto = async (destDir: string, items: ClipItem[]): Promise<void> => {
    // trashing goes through trashPaths (trashinfo metadata) — a raw move
    // into Trash/files orphans the .trashinfo OriginalPath chain
    if (isInTrashFiles(destDir)) {
      deps.notify("Can't move into Trash", "move", "error");
      return;
    }
    const srcs = items.filter((it) => !(it.isDir && isReallyWithinOrEqual(destDir, it.path))).map((it) => it.path);
    // everything filtered out = drop onto itself — say so instead of
    // reporting a confusing "Moved 0 items" via runTransfer
    if (!srcs.length) {
      deps.notify("Already here", "move", "info");
      return;
    }
    deps.log(
      `moveInto dest=${destDir} in=${items.length} out=${srcs.length} dropped=[${items
        .filter((it) => it.isDir && isReallyWithinOrEqual(destDir, it.path))
        .map((it) => it.path.split("/").pop())
        .join(",")}]`,
    );
    await deps.runTransfer(
      "move",
      destDir,
      srcs,
      `move ${srcs.length} item${srcs.length === 1 ? "" : "s"} to ${path.basename(destDir) || "/"}`,
    );
  };

  return {
    setClipboard,
    pasteSmart,
    moveInto,
    // live read — index/menus need the current clipboard without owning it
    getClipboard: (): FileOpsClipboardState => clipboard,
  };
};
