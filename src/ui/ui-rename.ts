// --- Inline rename/create: edit the tile label in place instead of a modal.
// Factory with injected ctx (renderer/colors/refs are live getters); the
// renameEdit state lives HERE behind getters so the keyboard router and
// renderGrid read it without a module-level import from index. ---
import { type CliRenderer, InputRenderable, type KeyEvent } from "@opentui/core";
import { link, mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { stepToUnit, type UndoJournalData, type UndoStep, type UndoUnit } from "../app/undo";
import { errCode, fsErrText, pathOccupied, splitStemExt, uniqueTarget } from "../fs/fsutil";
import { isArchiveUri } from "../fs/uri";
import type { NotifyLevel } from "../lib/notify-level";
import type { Theme } from "../config/config";
import type { MaybeNode } from "../lib/node-like";
import { fit } from "./style";
import type { PointerStyle } from "../lib/pointer";

type RenameEdit = { key: string; inputId: string; createKind?: "file" | "folder" };

export type RenameCtx = {
  // per-pane id prefix ("tfm-p0-"/"tfm-p1-") — the inline rename input is
  // namespaced so a path-edit on one pane can't collide with a rename on the
  // other (both used the global id tfm-rename-input). A getter: the rename
  // instance is shared across panes and acts on the active one.
  prefix: () => string;
  renderer(): CliRenderer;
  byId(id: string): MaybeNode;
  colors(): Theme;
  tileW(): number;
  tileRefs: Map<string, { tileId: string; labelId: string; baseFg: string; renameWidth?: number }>;
  stripSelectable(): void;
  renderAll(): void;
  renderGrid(): void | Promise<void>;
  performRename(p: string, name: string): void | Promise<void>;
  pushUndoBatch(label: string, units: UndoUnit[], redos: UndoUnit[], data?: UndoJournalData): void;
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  isVirtualCwd(): boolean;
  inTrashView(): boolean;
  cwd(): string;
  focusKeys(): string[];
  selectTileAt(idx: number): boolean;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

// nautilus naming for an unused "Untitled …" base: "Untitled 2.txt", "Untitled 3.txt" …
export const uniqueUntitledName = (dir: string, base: string): string => {
  const { stem, ext } = splitStemExt(base);
  let n = base;
  let i = 2;
  while (pathOccupied(path.join(dir, n))) n = `${stem} ${i++}${ext}`;
  return n;
};

// next name after `cur` when `cur` is KNOWN occupied (an EEXIST from the
// atomic claim proved it, whatever a stale occupancy check said): bump the
// trailing counter past it, then skip any honestly-occupied names
const nextUntitledName = (dir: string, cur: string): string => {
  const { stem, ext } = splitStemExt(cur);
  const m = /^(.*) (\d+)$/.exec(stem);
  const baseStem = m?.[1] ?? stem;
  let i = m?.[2] ? Number(m[2]) + 1 : 2;
  let n = `${baseStem} ${i}${ext}`;
  while (pathOccupied(path.join(dir, n))) n = `${baseStem} ${++i}${ext}`;
  return n;
};

export const tileLabelFor = (name: string, maxW: number): string =>
  name.length > maxW - 2 ? fit(name, maxW - 4) : name;

export const makeRename = (ctx: RenameCtx) => {
  let renameEdit: RenameEdit | null = null;

  // undo pair for an inline create: undo removes the entry, redo recreates it
  // empty. Redo reuses the journal interpreter so the live closure and the
  // persisted step can't drift apart. Labels carry the entry name (like the
  // rename label carries old → new) so multi-create undos stay clear.
  const pushCreateBatch = (kind: "file" | "folder", key: string): void => {
    const redoStep: UndoStep =
      kind === "folder" ? { op: "mkdir-if-missing", path: key } : { op: "write-empty-if-missing", path: key };
    ctx.pushUndoBatch(
      `new ${kind} ${path.basename(key)}`,
      [() => rm(key, { recursive: true })],
      [stepToUnit(redoStep)],
      { units: [{ op: "rm", path: key }], redos: [redoStep] },
    );
  };

  // restores the plain label node; commit=true runs performRename afterwards
  const finishInlineRename = (commit: boolean): void => {
    const edit = renameEdit;
    if (!edit) return;
    renameEdit = null;
    // the editor is gone — the cursor sits over its tile, but the tile's
    // over won't re-fire under a stationary mouse, so default (stale-
    // until-move, same rule as the highlight paint)
    ctx.setPointer("default");
    const input = ctx.byId(edit.inputId);
    const value = String(input?.value ?? "").trim();
    if (input) {
      try {
        input.parent?.remove(input);
      } catch {}
    }
    const refs = ctx.tileRefs.get(edit.key);
    const label = refs ? ctx.byId(refs.labelId) : null;
    if (label) {
      // The original label stays mounted (display:none while the editor is
      // open). Restoring THAT node preserves its exact content and layout:
      // rebuilding it from the basename used the grid tile width in list
      // view, leaving a cancelled rename visibly truncated.
      try {
        label.visible = true;
      } catch {}
    }
    ctx.stripSelectable();
    if (!commit || !value) {
      if (edit.createKind) {
        void rm(edit.key, { recursive: true, force: true })
          .then(() => ctx.renderAll())
          .catch(() => {
            // surface it: a silent rejection left the half-created entry on
            // disk AND on screen with no error and no repaint. force is safe
            // here — this key is the entry THIS session created (createKind is
            // set), not a user file the user might be editing elsewhere.
            ctx.notify("Entry not removed", "create cancelled", "error");
            void ctx.renderAll();
          });
      }
      return;
    }
    if (edit.createKind) {
      // the whole create is ONE user action: land the final name right here
      // (no performRename detour — that would push a second "rename" undo
      // batch and report "Renamed to …" for a file the user just made) and
      // push a single undo batch for the final path: undo deletes it, redo
      // recreates it
      const k = edit.key;
      const dir = path.dirname(k);
      if (value !== path.basename(k)) {
        // captured for the .then closure, where the edit's narrowing is gone
        const createKind = edit.createKind;
        // atomic landing: Linux rename would silently overwrite a raced
        // occupant, so the name is claimed with EEXIST-failing link(2)/mkdir(2)
        // instead of check-then-rename, retrying past collisions with the same
        // "name 2" dedupe the Untitled naming uses
        const landCreate = async (): Promise<string> => {
          let target = path.join(dir, value);
          for (let i = 0; i < 10; i++) {
            try {
              if (createKind === "folder") {
                await mkdir(target);
                // placeholder cleanup is best-effort: it may have gained
                // contents (ENOTEMPTY) or been removed externally (ENOENT)
                // since creation -- the landed target stands either way, so
                // a cleanup failure must not report the create as failed
                try {
                  await rmdir(k);
                } catch {}
              } else {
                await link(k, target); // same inode, placeholder consumed
                try {
                  await rm(k);
                } catch {}
              }
              return target;
            } catch (err) {
              if (errCode(err) !== "EEXIST") throw err;
              target = uniqueTarget(dir, path.basename(target));
            }
          }
          throw new Error(`already exists: ${value}`);
        };
        void landCreate()
          .then((target) => {
            if (createKind) pushCreateBatch(createKind, target);
            const msg = `Created ${path.basename(target)} · ctrl+z to undo`;
            ctx.notify(msg, "create", "success");
            void ctx.renderAll();
          })
          .catch((err: unknown) => {
            // the placeholder still exists under the old name — repaint it
            ctx.notify(`Create failed (${fsErrText(err)})`, "create failed", "error");
            void ctx.renderAll();
          });
        return;
      }
      pushCreateBatch(edit.createKind, k);
      const msg = `Created ${value} · ctrl+z to undo`;
      ctx.notify(msg, "create", "success");
      return;
    }
    // plain F2 rename: goes through performRename, which owns conflict
    // handling, undo units and the "Renamed a → b" reporting
    void ctx.performRename(edit.key, value);
  };

  const startInlineRename = (key: string, createKind?: "file" | "folder"): void => {
    if (renameEdit) finishInlineRename(false);
    // archive members are URIs, not fs paths (existsSync would refuse anyway,
    // with a misleading "source gone")
    if (isArchiveUri(key)) {
      ctx.notify("Archive contents are read-only", "rename", "error");
      return;
    }
    const refs = ctx.tileRefs.get(key);
    // stale selection (tile rebuilt under us, or the file vanished mid-press):
    // say so instead of dead-ending — keyboard rename gives no other signal
    if (!refs) {
      ctx.notify("Can't rename here", "rename", "error");
      return;
    }
    const tile = ctx.byId(refs.tileId);
    const label = ctx.byId(refs.labelId);
    if (!tile || !label || !pathOccupied(key)) {
      ctx.notify("Can't rename here (source gone)", "rename", "error");
      return;
    }
    // real class instance — mounts into the already-mounted tile
    const inputId = `${ctx.prefix()}rename-input`;
    const stale = ctx.byId(inputId);
    if (stale) {
      try {
        stale.parent?.remove?.(stale);
      } catch {}
    }
    const input = new InputRenderable(ctx.renderer(), {
      id: inputId,
      // Grid tiles publish their label width; list rows publish the name
      // column's width. The grid tile-width setting must not constrain an
      // editor that lives in a list row.
      width: Math.max(1, refs.renameWidth ?? ctx.tileW() - 2),
      value: path.basename(key),
      backgroundColor: ctx.colors().hoverBg,
      focusedBackgroundColor: ctx.colors().accentBg,
      textColor: ctx.colors().white,
    });
    try {
      tile.insertBefore(input, label);
    } catch {
      tile.add(input);
    }
    try {
      // Keep the label mounted but take it out of layout. Restoring this
      // exact node keeps the original text, truncation and centering intact.
      label.visible = false;
    } catch {}
    renameEdit = { key, inputId, ...(createKind ? { createKind } : {}) };
    // the editor owns the keyboard now — text pointer until it lands
    ctx.setPointer("text");
    input.on?.("enter", () => finishInlineRename(true));
    const prevHandler = input.handleKeyPress?.bind(input);
    input.handleKeyPress = (k: KeyEvent) => {
      if (k?.name === "escape") {
        finishInlineRename(false);
        return true;
      }
      return prevHandler ? prevHandler(k) : false;
    };
    setTimeout(() => {
      try {
        input.focus();
      } catch {}
    }, 20);
    ctx.stripSelectable();
  };

  // nautilus-style: the entry is created immediately with a default name, then
  // its label edits in place; esc/empty name deletes it again. createKind MUST
  // ride along — without it the commit looked like a plain rename (a
  // "Renamed to …" toast and a second undo batch for a file just created).
  const startInlineCreate = (kind: "file" | "folder"): void => {
    if (renameEdit) finishInlineRename(false);
    // trash and virtual views are read-only workspaces, not creation targets
    if (ctx.isVirtualCwd() || ctx.inTrashView()) {
      ctx.notify("Can't create here", "create", "error");
      return;
    }
    // claim the name atomically, like landCreate below: "wx"/bare mkdir fail
    // EEXIST on a raced occupant instead of truncating/succeeding silently,
    // and the retry steps to the next Untitled name (bounded like landCreate)
    const claim = async (): Promise<string> => {
      const dir = ctx.cwd();
      let name = uniqueUntitledName(dir, kind === "folder" ? "Untitled folder" : "Untitled.txt");
      for (let i = 0; i < 10; i++) {
        const target = path.join(dir, name);
        try {
          if (kind === "folder") await mkdir(target);
          else await writeFile(target, "", { flag: "wx" });
          return target;
        } catch (err) {
          if (errCode(err) !== "EEXIST") throw err;
          name = nextUntitledName(dir, name);
        }
      }
      throw new Error(`already exists: ${name}`);
    };
    void claim()
      .then(async (target) => {
        await ctx.renderGrid();
        const idx = ctx.focusKeys().indexOf(target);
        if (idx >= 0) ctx.selectTileAt(idx);
        startInlineRename(target, kind);
      })
      .catch((err) => {
        const summary = `Create failed (${fsErrText(err)})`;
        ctx.notify(summary, "create failed", "error");
      });
  };

  return {
    isRenaming: (): boolean => renameEdit !== null,
    renameEditKey: (): string | null => renameEdit?.key ?? null,
    clearRenameEdit: (): void => {
      renameEdit = null;
    },
    finishInlineRename,
    startInlineRename,
    startInlineCreate,
  };
};
