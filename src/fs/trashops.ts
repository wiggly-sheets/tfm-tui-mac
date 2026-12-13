import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  allTrashFilesDirs,
  failSuffix,
  countTrashItems,
  fileIdOf,
  fileIdMatches,
  fsErrText,
  isTrashMetaItem,
  pathOccupied,
  pruneTrashMeta,
  rmTrashInfoForPath,
  trashDir,
  trashFilesDir,
  trashInfoPathForTrashFile,
  TrashPartialMoveError,
  xdgTrashMove,
  safeRestoreMove,
} from "./fsutil";
import { defaultSudoExec, isPrivilegeError, makeSudoGate, runSudoTool, sudoRmArgv, type SudoExecFn } from "./elevate";
import { rmTreeProgress, scanTree, type TransferSink } from "./transfer";
import { sharedOpQueue } from "../lib/op-queue";
import { checkPluginVeto, sharedPluginHooks } from "../lib/plugin-hooks";
import type { NotifyLevel } from "../lib/notify-level";
import { isNetworkPathAsync } from "./network";
import { isDarwin } from "./darwin";
import { fileUriToPath } from "./uri";
import type { UndoJournalData, UndoStep, UndoUnit } from "../app/undo";

// --- Trash operations: trash / restore / delete-forever / empty. The fs
// primitives come from fsutil; UI feedback (leveled toast notifications,
// refresh) and the undo stack arrive through an injected sink, so this module
// never touches the renderer or app state.
//
// Concurrency: every op runs through the shared serial queue so two rapid
// trashes, a paste during a move, or undo mid-transfer never interleave on
// the same paths. The public methods stay fire-and-forget (void) for
// backwards compat but also return a Promise callers/tests can await. ---

type TrashOpName = "trash" | "restore" | "delete-forever" | "empty";

// delete-progress driver (optional; the wiring supplies the prog/toast glue,
// which lives in ui-progress). When present, deleteForever/emptyTrash pre-scan
// for totals and stream per-file checkpoints through `sink`, so the toast
// shows counts and cancel stops mid-tree. Absent = plain rm (headless callers).
export type DeleteProgress = {
  sink: TransferSink;
  /** reset counters, set totals, arm the toast when it's worth showing */
  start(totalFiles: number, totalBytes: number): void;
  /** pre-scan tick (optional): live "counting N files…" before totals exist */
  counting?: (files: number) => void;
  cancelled(): boolean;
  /** swap the live toast for the final state (no-op when none showed) */
  finish(msg: string): void;
  /** clear the active flag */
  stop(): void;
};

export type TrashOpsSink = {
  /** push a completed undo batch (already paired with redos) */
  pushUndoBatch(label: string, units: UndoUnit[], redos: UndoUnit[], data?: UndoJournalData): void;
  /** optional delete-progress driver (see DeleteProgress) */
  deleteProgress?: DeleteProgress;
  /** leveled toast notification (the status bar is selection info only) */
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  /** schedule a grid refresh */
  renderAll(): void;
  /** debug event log — undo/redo closures fail silently otherwise */
  log?(msg: string): void;
  // plugin event fan-out: fires on every completion (op names are the stable
  // vocabulary — trash/restore/delete-forever/empty, never method names).
  // Never throws into the op.
  onEvent?(op: TrashOpName, paths: string[]): void;
  // sudo escalation seams (wiring injects the prompt-backed impl; tests fake).
  // Only the irreversible deletes escalate: trash/restore stay unprivileged
  // by design (a sudo-trashed file is root-owned in the user's trash, and the
  // undo closures have no privilege — the restore would fail with no undo).
  ensureSudo?: (opLabel: string) => Promise<boolean>;
  sudoExec?: SudoExecFn;
  // trash FILES dirs to empty (tests inject fakes; default enumerates home +
  // every mounted per-volume trash — $topdir/.Trash-$uid via /proc/mounts on
  // Linux, /Volumes/.Trashes via `mount` on darwin). Wiring passes nothing.
  trashFilesDirs?: () => string[];
};

// XDG trashinfo -> original absolute path. Spec says URL-encoded; nautilus
// writes bare encoded abs paths (and sometimes file:// URIs).
export const trashOrigPath = async (name: string, platform: string = process.platform): Promise<string | null> => {
  try {
    const raw = await readFile(path.join(trashDir(platform), "info", `${name}.trashinfo`), "utf8");
    return parseTrashOrig(raw);
  } catch {
    return null;
  }
};

// sibling-aware original-path lookup for per-mount trashes: <root>/files/<name>
// resolves via <root>/info/<name>.trashinfo. Native darwin landings resolve via
// their <root>/.tfm-info/<name>.trashinfo sidecar (see fsutil's
// trashInfoPathForTrashFile). No home fallback when the sibling exists but is
// unreadable — a home entry with the same basename belongs to a different file,
// and restoring the per-mount file to the home file's Path= would misplace it.
// Home lookup serves bare names (backwards compat) only.
export const trashOrigPathForFile = async (
  trashFilePath: string,
  platform: string = process.platform,
): Promise<string | null> => {
  const sibling = trashInfoPathForTrashFile(trashFilePath, platform);
  if (sibling) {
    try {
      return await readFile(sibling, "utf8").then(parseTrashOrig);
    } catch {
      return null;
    }
  }
  return trashOrigPath(path.basename(trashFilePath), platform);
};

const parseTrashOrig = (raw: string): string | null => {
  const m = raw.match(/^Path=(.+)$/m);
  if (!m?.[1]) return null;
  let p = m[1].trim();
  // file:// URIs go through the one decoder (uri.ts): it strips an
  // authority host (file://localhost/…, file://host/…) instead of letting
  // path.resolve turn "host/path" into a cwd-relative path, and rejects
  // non-file schemes / ".." escapes. The bare form is the legacy XDG
  // spelling (percent-encoded absolute path), decoded inline as before.
  if (p.startsWith("file://")) return fileUriToPath(p);
  try {
    p = decodeURIComponent(p);
  } catch {}
  return path.resolve(p);
};

export const makeTrashOps = (sink: TrashOpsSink, platform: string = process.platform) => {
  const queue = sharedOpQueue();
  const sudoExec = sink.sudoExec ?? defaultSudoExec;
  // one password gate per op (memoized per call below via needSudo closures)
  const sudoRm = (p: string): Promise<void> => runSudoTool(sudoExec, sudoRmArgv(p));
  const emit = (op: TrashOpName, paths: string[]): void => {
    try {
      sink.onEvent?.(op, [...paths]);
    } catch {}
  };
  // plugin veto channel: a beforeFileOp hook can block trash/restore/delete
  const vetoedByPlugin = (op: TrashOpName, paths: string[]): boolean =>
    checkPluginVeto(sharedPluginHooks(), sink.notify, op, paths);

  const trashPaths = (paths: string[]): Promise<void> => {
    // network shares have no usable trash: xdgTrashMove would write a LOCAL
    // .trashinfo pointing at a FUSE path that dies on unmount (unrestorable,
    // remote file gone) — refuse instead of pretending it worked. Awaited on
    // darwin so a cold mount-table cache can't let a share through.
    const veto = async (): Promise<boolean> => {
      for (const p of paths) {
        if (await isNetworkPathAsync(p, platform)) return true;
      }
      return false;
    };
    if (vetoedByPlugin("trash", paths)) return Promise.resolve();
    const run = queue.enqueue(async () => {
      if (await veto()) {
        sink.notify("Trash isn't available on network locations", "trash", "error");
        return;
      }
      const units: UndoUnit[] = [];
      const redos: UndoUnit[] = [];
      const dUnits: UndoStep[] = [];
      const dRedos: UndoStep[] = [];
      let ok = 0;
      const failWhy = new Set<string>();
      // entries that landed in the trash but whose SOURCE could not be
      // removed — the entry is restorable (its .trashinfo was kept), but the
      // source still holds leftovers, so the report must say so and name the
      // trash path.
      const partial: string[] = [];
      // the undo/journal/redo units for ONE trashed entry (the same shape for
      // a clean trash and for a partial one — the entry is in the trash
      // either way, so it is undoable either way)
      const pushTrashEntry = (loc: string, orig: string): void => {
        const hit = path.basename(loc);
        const from = path.join(path.dirname(loc), hit);
        units.push(async () => {
          await safeRestoreMove(from, orig);
          await rmTrashInfoForPath(from, sink.log?.bind(sink), platform);
        });
        dUnits.push({ op: "restore-move", from, to: orig });
        dUnits.push({ op: "rm-trashinfo", name: hit, path: from });
        // orig already absent = the redo end-state (silent no-op); a real
        // trash failure must throw so runBatch tallies it in the redo summary
        redos.push(async () => {
          if (pathOccupied(orig)) await xdgTrashMove(orig, platform);
        });
        dRedos.push({ op: "trash-if-exists", path: orig });
      };
      for (const p of paths) {
        // always trash via our own trash lane: we control the final name, so the
        // undo unit pairs deterministically (a before/after listing diff could
        // mis-pair when something else trashes a similar name concurrently)
        try {
          const loc = await xdgTrashMove(p, platform);
          pushTrashEntry(loc, p);
          ok++;
        } catch (err) {
          if (err instanceof TrashPartialMoveError) {
            // the copy LANDED: the file is complete in the trash root and its
            // .trashinfo was kept (the entry is the user's only complete
            // copy). Only the SOURCE removal failed — count the item as
            // trashed, keep it undoable, and report the partial state with
            // the trash path (a bare "FAILED" would hide where the data is).
            partial.push(err.trashPath);
            pushTrashEntry(err.trashPath, p);
            ok++;
            continue;
          }
          failWhy.add(fsErrText(err));
        }
      }
      if (units.length)
        sink.pushUndoBatch(`trash ${ok} item${ok === 1 ? "" : "s"}`, units, redos, { units: dUnits, redos: dRedos });
      sink.renderAll();
      const failed = paths.length - ok;
      // the partial tail names the trash path — the user has to know where
      // their data is (the source is not fully gone)
      const partialTail = partial.length
        ? ` · source partially removed · ${partial[0]}${partial.length > 1 ? ` (+${partial.length - 1} more)` : ""}`
        : "";
      // full success omits the total (it equals ok); partial failures read
      // "ok of N". The undo hint shows whenever anything landed (ok > 0),
      // not just on clean sweeps.
      const summary = failed
        ? `Trashed ${ok} of ${paths.length} · ${failSuffix(failed, failWhy)}${partialTail}`
        : `Trashed ${ok} item${ok === 1 ? "" : "s"}${partialTail}`;
      const hinted = ok > 0 ? `${summary} · ctrl+z to undo` : summary;
      if (failed > 0 || partial.length > 0) sink.notify(hinted, "trash failed", "error");
      else sink.notify(hinted, "trash", "success");
      emit("trash", paths);
    });
    // fire-and-forget safe: outcomes are reported via sink, never thrown —
    // return the guarded promise (not the raw one) so `void` callers can
    // never observe an unhandled rejection either
    return run.catch(() => {});
  };

  const restoreFromTrash = (paths: string[]): Promise<void> => {
    if (vetoedByPlugin("restore", paths)) return Promise.resolve();
    const run = queue.enqueue(async () => {
      const units: UndoUnit[] = [];
      const redos: UndoUnit[] = [];
      // journal: undos only. The redo needs a runtime trash location (re-trash
      // then re-resolve), which step data can't express — same precedent as
      // replace-stash batches, which also ship without redos.
      const dUnits: UndoStep[] = [];
      const dRedos: UndoStep[] = [];
      let ok = 0;
      const failWhy = new Set<string>();
      for (const src of paths) {
        const orig = await trashOrigPathForFile(src, platform);
        if (!orig) {
          // No recorded origin: Finder-trashed items have no "Put Back" API
          // (the old osascript did not compile and claimed success anyway), so
          // this is an honest failure — never a success toast with no move.
          failWhy.add(isDarwin(platform) ? "no recorded origin (Finder or an older tfm version)" : "no trashinfo");
          continue;
        }
        try {
          // safeRestoreMove owns the occupied-target bump (never clobbers)
          // and returns the final dest for the journal + cleanup below
          const restoredDest = await safeRestoreMove(src, orig);
          await rmTrashInfoForPath(src, sink.log?.bind(sink), platform);
          const rid = fileIdOf(restoredDest);
          // undo = re-trash the restored file. The actual trash landing path is
          // generated at undo time (xdgTrashMove picks a name on collision),
          // and redo must restore from THAT path: re-resolving it after the
          // undo already re-trashed returns null on the common
          // collision-rename case, so redo would restore to the original path
          // or no-op. Capture the landing in the shared closure; the journal
          // ships without redos (same precedent as replace-stash), so this is
          // live-only — a restart leaves the file trashed with no redo.
          let loc: string | null = null;
          units.push(async () => {
            try {
              if (!pathOccupied(restoredDest)) return;
              if (rid && !fileIdMatches(rid, restoredDest)) {
                sink.log?.(`undo restore ${restoredDest}: file replaced since op, skipped`);
                return;
              }
              loc = await xdgTrashMove(restoredDest, platform);
            } catch (err) {
              sink.log?.(`undo restore ${restoredDest}: ${fsErrText(err)}`);
              throw err;
            }
          });
          dUnits.push({ op: "trash", path: restoredDest, ...(rid ?? {}) });
          // undo skipped (!loc) = nothing to redo, silent no-op; real
          // failures below must throw so the redo summary reports them
          redos.push(async () => {
            if (!loc) {
              sink.log?.(`redo restore ${restoredDest}: nothing to redo (undo skipped)`);
              return;
            }
            const back = await trashOrigPathForFile(loc, platform);
            await safeRestoreMove(loc, back ?? restoredDest);
            await rmTrashInfoForPath(loc, sink.log?.bind(sink), platform);
          });
          ok++;
        } catch (err) {
          failWhy.add(fsErrText(err));
        }
      }
      if (units.length)
        sink.pushUndoBatch(`restore ${ok} item${ok === 1 ? "" : "s"}`, units, redos, {
          units: dUnits,
          redos: dRedos,
        });
      sink.renderAll();
      const failed = paths.length - ok;
      const base = failed
        ? `Restored ${ok} of ${paths.length} · ${failSuffix(failed, failWhy)}`
        : `Restored ${ok} item${ok === 1 ? "" : "s"}`;
      const summary = !failed || ok > 0 ? `${base} · ctrl+z to undo` : base;
      sink.notify(summary, failed ? "restore failed" : "restore", failed ? "error" : "success");
      emit("restore", paths);
    });
    return run.catch(() => {});
  };

  // shared delete core (deleteForever + emptyTrash): pre-scan for honest
  // toast totals, then the per-item loop — cancel checks (including the
  // post-gate re-check: ✕ during the password prompt must abort, not exec),
  // one password gate per batch, sudo rm -rf with the same trashinfo
  // accounting. Irreversible by design — no undo batch either way.
  const scanTotals = async (items: string[], dp: NonNullable<TrashOpsSink["deleteProgress"]>): Promise<void> => {
    // a cancel already set at entry is stale (left by a previous op) and
    // start() below clears it; only a cancel raised DURING this scan must
    // abort the delete, because start() would clear that one too
    const cancelledAtEntry = dp.cancelled();
    let files = 0;
    let bytes = 0;
    for (const p of items) {
      // ✕ during a long pre-scan must stop the scan, not just the later loop
      if (dp.cancelled()) break;
      const base = files;
      try {
        const r = await scanTree(p, (f) => {
          if (dp.cancelled()) throw new Error("cancelled");
          dp.counting?.(base + f);
        });
        files += r.files;
        bytes += r.bytes;
      } catch {
        if (dp.cancelled()) break;
      }
    }
    // cancelled mid-scan: skip start() (it resets the flag) so rmMany's
    // loop-top check reports the cancel and deletes nothing
    if (!cancelledAtEntry && dp.cancelled()) return;
    dp.start(files || Math.max(1, items.length), bytes);
  };
  const rmMany = async (
    items: string[],
    dp: TrashOpsSink["deleteProgress"],
    sudoLabel: string,
  ): Promise<{ ok: number; cancelled: boolean; failWhy: Set<string> }> => {
    let ok = 0;
    let cancelled = false;
    const failWhy = new Set<string>();
    // one password gate per batch: a "no" must not re-prompt per file
    const needSudo = makeSudoGate(sink.ensureSudo, sudoLabel);
    // sibling-aware sidecar cleanup ONLY: a non-landing path must never take
    // rmTrashInfoForPath's home fallback by basename — that sidecar belongs
    // to a different trashed file and deleting it orphans its restore origin
    const rmTrashSidecar = async (p: string): Promise<void> => {
      if (trashInfoPathForTrashFile(p, platform)) await rmTrashInfoForPath(p, sink.log?.bind(sink), platform);
    };
    try {
      for (const p of items) {
        if (dp?.cancelled()) {
          cancelled = true;
          break;
        }
        try {
          if (dp) await rmTreeProgress(p, dp.sink);
          else await rm(p, { recursive: true });
          await rmTrashSidecar(p);
          ok++;
        } catch (err) {
          // cancel raced the last file: the checkpoint threw, not the fs
          if (dp?.cancelled()) {
            cancelled = true;
            break;
          }
          // privilege failure → password gate once, then sudo rm -rf
          // (irreversible op: no undo batch to keep privilege-consistent).
          // Re-check cancel after the gate: ✕ during the password prompt
          // must abort, not exec.
          let failure: unknown = err;
          if (isPrivilegeError(err)) {
            const sudoOk = await needSudo();
            if (dp?.cancelled()) {
              cancelled = true;
              break;
            }
            if (sudoOk) {
              try {
                await sudoRm(p);
                await rmTrashSidecar(p);
                ok++;
                continue;
              } catch (sudoErr) {
                failure = sudoErr;
              }
            }
          }
          failWhy.add(fsErrText(failure));
        }
      }
    } finally {
      dp?.stop();
    }
    return { ok, cancelled, failWhy };
  };

  const deleteForever = (paths: string[]): Promise<void> => {
    if (vetoedByPlugin("delete-forever", paths)) return Promise.resolve();
    const run = queue.enqueue(async () => {
      const dp = sink.deleteProgress;
      // pre-scan so the toast has honest totals; a vanished path scans as 0
      if (dp) await scanTotals(paths, dp);
      const { ok, cancelled, failWhy } = await rmMany(paths, dp, `delete ${paths.length} items`);
      sink.renderAll();
      const failed = paths.length - ok;
      // irreversible by design — no undo batch; say so explicitly
      const summary = cancelled
        ? `Delete cancelled · ${ok} of ${paths.length} removed`
        : failed
          ? `Deleted ${ok} of ${paths.length} · ${failSuffix(failed, failWhy)}`
          : `Deleted ${ok} item${ok === 1 ? "" : "s"} · cannot be undone`;
      if (dp) dp.finish(cancelled ? "✗ Delete cancelled" : failed ? "✗ Delete failed" : `✓ Deleted ${ok}`);
      if (cancelled) sink.notify(summary, "delete cancelled", "info");
      else if (failed > 0) sink.notify(summary, "delete failed", "error");
      else sink.notify(summary, "delete", "success");
      emit("delete-forever", paths);
    });
    return run.catch(() => {});
  };

  const emptyTrash = (): Promise<void> => {
    if (vetoedByPlugin("empty", [])) return Promise.resolve();
    const run = queue.enqueue(async () => {
      const homeFiles = trashFilesDir(platform);
      let names: string[];
      try {
        names = await readdir(homeFiles);
      } catch (err) {
        const reason = fsErrText(err);
        sink.renderAll();
        sink.notify(`Could not read trash (${reason})`, "empty failed", "error");
        emit("empty", []);
        return;
      }
      // a native-darwin root holds tfm's .tfm-info sidecar dir NEXT TO the
      // entries: never an item to delete, and stale sidecars (landing gone) are
      // pruned here so the metadata can't outlive what it describes
      pruneTrashMeta(homeFiles, platform);
      names = names.filter((k) => !isTrashMetaItem(k, platform));
      const items = names.map((k) => path.join(homeFiles, k));
      // per-mount trashes ($topdir/.Trash-$uid) accumulate entries with no
      // other UI path to empty them — include every mounted one. Extra roots
      // read best-effort (a device yanked mid-empty just yields per-item
      // failures below); home stays the source of truth above.
      const dirs = sink.trashFilesDirs ? sink.trashFilesDirs() : await allTrashFilesDirs(undefined, platform);
      for (const dir of new Set(
        dirs.map((d) => {
          try {
            return path.resolve(d);
          } catch {
            return d;
          }
        }),
      )) {
        try {
          if (path.resolve(dir) === path.resolve(homeFiles)) continue;
        } catch {
          continue;
        }
        try {
          pruneTrashMeta(dir, platform);
          for (const k of await readdir(dir)) {
            if (isTrashMetaItem(k, platform)) continue;
            items.push(path.join(dir, k));
          }
        } catch {
          // unreadable extra root — skip it, home items still empty
        }
      }
      const total = items.length;
      const dp = sink.deleteProgress;
      if (dp) await scanTotals(items, dp);
      const { ok: n, cancelled, failWhy } = await rmMany(items, dp, "empty trash");
      sink.renderAll();
      const failed = total - n;
      if (cancelled) {
        const summary = `Empty cancelled · ${n} of ${total} removed`;
        sink.notify(summary, "empty cancelled", "info");
        dp?.finish("✗ Delete cancelled");
        emit("empty", []);
        return;
      }
      if (failed > 0) {
        dp?.finish("✗ Delete failed");
        sink.notify(`Emptied ${n} of ${total} · ${failSuffix(failed, failWhy)}`, "empty failed", "error");
        emit("empty", []);
        return;
      }
      dp?.finish(`✓ Emptied ${n}`);
      // irreversible by design — no undo batch; say so explicitly.
      const summary = `Emptied ${n} item${n === 1 ? "" : "s"} · cannot be undone`;
      sink.notify(summary, "empty", "success");
      emit("empty", []);
    });
    // fire-and-forget safe: outcomes are reported via sink, never thrown
    return run.catch(() => {});
  };

  return { trashPaths, restoreFromTrash, deleteForever, emptyTrash };
};

// --- Trash-bound Yes/No wrappers: label + verb bindings onto the floating
// confirm dialog (both are destructive → danger styling). Extracted so the
// exact prompts are testable without a renderer. ---
type TrashConfirmsCtx = {
  confirm(message: string, yesLabel: string, onYes: () => void, danger?: boolean): void;
  emptyTrash(): void;
  deleteForever(paths: string[]): void;
};

export const makeTrashConfirms = (ctx: TrashConfirmsCtx, platform: string = process.platform) => {
  const confirmEmptyTrash = async (): Promise<void> => {
    // count is best-effort (home trash only; -1 when unreadable) — the prompt
    // names the count when known so "empty everything" isn't a blind click.
    // Async on darwin: mount probe runs with a bounded timeout so it never
    // blocks the event loop (a hung network mount would freeze the TUI).
    const n = await countTrashItems(undefined, platform);
    const what = n >= 0 ? `Empty Trash (${n} item${n === 1 ? "" : "s"})?` : "Empty Trash?";
    ctx.confirm(`${what} This cannot be undone.`, "Empty Trash", () => ctx.emptyTrash(), true);
  };

  const confirmDeleteForever = (paths: string[]): void => {
    ctx.confirm(
      `Permanently delete ${paths.length} item${paths.length === 1 ? "" : "s"}? This cannot be undone.`,
      "Delete permanently",
      () => ctx.deleteForever(paths),
      true,
    );
  };

  return { confirmEmptyTrash, confirmDeleteForever };
};
