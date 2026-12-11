// --- Grid input: the tile/row mouse pipeline (selection, deferred ctrl
// toggle, internal drag state, drop targeting, drag ghost) as a factory with
// injected UI callbacks. Owns the shared drag state singleton (`gridDrag`)
// that the sidebar, OSC 72 bridge and keyboard paths read. No module-level
// imports from the renderer — everything flows through ctx. ---

import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import type { ListEntry } from "../ui/ui-menu";
import { isAppBundle, isDarwin } from "../fs/darwin";
import type { ClipItem } from "../lib/file-op-types";

// re-exported for the existing importers (ui-chrome and friends); the type
// itself lives in the lib leaf so fs/dnd never pull it through ui
export type { ClipItem } from "../lib/file-op-types";

// What makeEntryMouseHandlers hands the grid to spread onto a tile: the tile
// mouse pipeline, typed so a misspelled handler name is a compile error.
export type TileMouseHandlers = {
  onMouseDown: (ev: TileMouseEvent) => void;
  onMouseUp: () => void;
  onMouseDragEnd: () => void;
  onMouseDrag: (ev: TileMouseEvent) => void;
  onMouseDrop: () => void;
};

// Mouse-event shape the tile pipeline actually reads (cell coords, button,
// modifiers). The renderer hands a richer object; handlers only touch these.
export type TileMouseEvent = {
  x: number;
  y: number;
  button?: number;
  modifiers?: { ctrl?: boolean; shift?: boolean; alt?: boolean };
  stopPropagation?(): void;
};

// Tile highlight states painted by selection.setTileVisual. Names replace the
// bare 0/1/2 literals at call sites — Rest also covers the cut-dim case (the
// dim itself is resolved inside setTileVisual via isCutKey). Cursor is the
// keyboard cursor on an UNSELECTED tile: accent icon + accent label over the
// rest surface (it is not a raster state of its own — setTileVisual maps it
// onto the existing accent raster state).
export const TileVisual = { Rest: 0, Hover: 1, Selected: 2, Cursor: 3 } as const;
export type TileVisualMode = (typeof TileVisual)[keyof typeof TileVisual];

// structural view of a tile ref — the full TileRefs in ./selection satisfies this
export type GridTileRef = { selected: boolean; isDir: boolean };

// shared drag state: one plain mutable object so the wiring closures and the
// handlers here see the same fields without getter/setter plumbing.
//
// `keys` is a getter/setter pair over a backing field: the fallback drag
// (no-mouse terminals) arms its pickup on a tile press, so its keys live in
// fallbackDrag and every existing consumer (place drop, tab drop, the
// embedded-terminal paste) reads them through gridDrag.keys — one seam, no
// per-caller plumbing.
export const gridDrag = {
  _keys: null as ClipItem[] | null,
  get keys(): ClipItem[] | null {
    return this._keys ?? fallbackDrag.keys;
  },
  set keys(v: ClipItem[] | null) {
    this._keys = v;
    // nulling the drag payload clears the fallback's too: the fallback
    // (no-mouse terminals) arms its pickup on a tile press, so every
    // consumer that nulls gridDrag.keys (finishDragState, place drop,
    // tab drop, pane-background drop) must also clear the fallback state
    if (v === null) fallbackDrag.keys = null;
  },
  ctrl: false, // ctrl+drag = internal move, plain drag = external OSC 72
  active: false,
  dropTarget: null as string | null,
  startX: 0,
  startY: 0,
  // fallback drag (no-mouse / no-OSC-72 terminals): a long-press picks up
  // the live selection and arms the EXISTING drop pipeline, so the next folder
  // click moves it. Distinct from the motion-tripped flag: the fallback has
  // no pointer grab and no hover, so it never paints grabbing/not-allowed.
  fallback: false,
  // ctrl+press defers its toggle until we know it was a click, not a drag —
  // toggling at mousedown unselected the pressed tile and emptied the payload
  pendingKey: null as string | null,
  pendingState: false,
};

// fallback drag state: the pickup is armed by a long-press timer, so the
// keys live here (not on gridDrag) and the timer is cancellable. Distinct
// from gridDrag.active: the fallback has no pointer grab and no hover, so
// it never paints grabbing/not-allowed.
export const fallbackDrag = {
  keys: null as ClipItem[] | null,
  timer: null as ReturnType<typeof setTimeout> | null,
};

// --- ctx sections (intersected below; runtime object stays flat) ---
/** Selection state + visuals (owned by ./selection). */
export type GridSelectionDeps = {
  tileRefs: Map<string, GridTileRef>;
  setTileVisual(key: string, mode: TileVisualMode): void;
  updateSelectionStatusReal(): void;
  renderPreview(): void | Promise<void>;
  clearTileSelection(): void;
  selectRange(from: number, to: number): void;
  getSelAnchor(): number | null;
  setSelAnchor(v: number | null): void;
  getFocusIdx(): number;
  setFocusIdx(v: number): void;
  selPaths(): ClipItem[];
};
/** Context menu + inline rename (owned by the menu/rename widgets). */
export type GridMenuDeps = {
  openContextMenu(x: number, y: number, title: string, entries: ListEntry[]): void;
  fileEntriesFor(key: string, isDir: boolean, x: number, y: number): ListEntry[];
  closeFileMenu(): void;
  renameEditKey(): string | null;
  finishInlineRename(commit: boolean): void;
};
/** Navigation + open + drop-into (owned by nav/fileops/chrome wirings). */
export type GridNavDeps = {
  navigate(dir: string): void;
  openFileDefault(p: string): void;
  moveInto(destDir: string, items: ClipItem[]): Promise<void>;
};

export type GridInputCtx = {
  byId(id: string): MaybeNode;
  termW(): number;
  termH(): number;
  dblClickMs(): number;
  // config knob [ui] drag-threshold-cells (default 1); read live at drag time
  dragThresholdCells?(): number;
  setStatusMsg(msg: string): void;
  log(msg: string): void;
  // dual pane: focus this tile's pane on press. Tile mousedown stops
  // propagation, so the scroller's own focusPane never sees a file click —
  // without this, clicking a tile in pane 1 leaves pane 0 active (status,
  // preview and every keybind then target the wrong side).
  focusPane?(): void;
  // blur the embedded terminal on any tile press: tile mousedown stops
  // propagation so the scroller's blurTerminal never runs, and a stale
  // termFocused flag makes ownsKeyboard() swallow every key with a lying
  // "Terminal owns keyboard" toast
  blurTerminal?(): void;
  // hand the keyboard back to the grid on any tile press: the sidebar
  // swallows EVERY key while it holds keyboard focus, and clicking a file
  // is what takes the focus back (without it, j/k/enter stayed dead in the
  // grid after a keyboard focus of the sidebar)
  blurSidebar?(): void;
  // animate the tile hover (instant highlight + one-cell lift, [ui] file-
  // hover-animation). Absent = today's instant paint via setTileVisual.
  hoverAnim?(key: string, hovered: boolean): void;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  // Absent = no pointer changes (old fakes keep working).
  setPointer?(style: PointerStyle): void;
  // fallback drag (no-mouse terminals): a long-press picks up the selection
  // and arms the EXISTING drop pipeline, so the next folder click moves it.
  // A getter (the capability decision is built AFTER the grid, in wireDnd);
  // absent or returning null = today's behavior unchanged (old fakes keep
  // working, and SGR/OSC-72 terminals stay byte-identical).
  fallbackDrag?: () => { pickupMs(): number } | null;
} & GridSelectionDeps &
  GridMenuDeps &
  GridNavDeps;

export const DRAG_GHOST_ID = "tfm-drag-ghost";

export const commitPendingCtrlToggle = (ctx: GridInputCtx): void => {
  const k = gridDrag.pendingKey;
  gridDrag.pendingKey = null;
  if (!k || gridDrag.active) return;
  const refs = ctx.tileRefs.get(k);
  if (!refs) return;
  refs.selected = gridDrag.pendingState;
  ctx.setTileVisual(k, gridDrag.pendingState ? TileVisual.Selected : TileVisual.Rest);
  ctx.updateSelectionStatusReal();
  void ctx.renderPreview();
};

const updateDragGhost = (ctx: GridInputCtx, x: number, y: number): void => {
  const g = ctx.byId(DRAG_GHOST_ID);
  if (!g) return;
  try {
    const n = gridDrag.keys?.length ?? 0;
    const label = `moving ${n} item${n === 1 ? "" : "s"}`;
    const t = ctx.byId(`${DRAG_GHOST_ID}-label`);
    if (t && t.content !== label) t.content = label;
    g.width = label.length + 2;
    g.left = Math.max(0, Math.min(x + 1, ctx.termW() - label.length - 2));
    g.top = Math.max(0, Math.min(y + 1, ctx.termH() - 1));
    g.visible = true;
  } catch {}
};

const hideDragGhost = (ctx: GridInputCtx): void => {
  const g = ctx.byId(DRAG_GHOST_ID);
  if (g) {
    try {
      g.visible = false;
    } catch {}
  }
};

export const finishDragState = (ctx: GridInputCtx): void => {
  const wasActive = gridDrag.active;
  ctx.log(`finishDragState active=${gridDrag.active} target=${gridDrag.dropTarget}`);
  gridDrag.pendingKey = null;
  hideDragGhost(ctx);
  gridDrag.ctrl = false;
  if (gridDrag.dropTarget) {
    const r = ctx.tileRefs.get(gridDrag.dropTarget);
    if (r && !r.selected) ctx.setTileVisual(gridDrag.dropTarget, TileVisual.Rest);
  }
  gridDrag.dropTarget = null;
  gridDrag.active = false;
  gridDrag.keys = null;
  // central pointer restore: every cleanup path (tile drop, pane-background
  // drop, sidebar drop, deferred release) heals through here; the tile drop
  // re-applies its own pointer afterwards
  ctx.setPointer?.("default");
  // release without a drop: "Dragging N items…" must not linger — restore the
  // selection status (a real drop overwrites it with the move/copy progress)
  if (wasActive) ctx.updateSelectionStatusReal();
};

// release fires on the source before `drop` reaches the target — defer cleanup
export const scheduleDragCleanup = (ctx: GridInputCtx): void => {
  setTimeout(() => finishDragState(ctx), 0);
};

// --- Rubber-band selection (marquee over empty grid space) ---
// Owns the band gesture state: the band NODE is created by the boot layout
// (id: BAND_ID), this module only moves/hides it and commit-picks tiles.
// Module-level state mirrors the gridDrag singleton above.

export type BandCtx = {
  byId(id: string): MaybeNode;
  tileRefs: Map<string, { selected: boolean; tileId: string; tileNode?: MaybeNode }>;
  // keys currently mounted in the window: hit-testing only needs these (a
  // 10k-folder band otherwise does one full-tree byId per ref). Absent = all.
  visibleKeys?(): ReadonlySet<string> | null;
  clearTileSelection(): void;
  setTileVisual(key: string, mode: TileVisualMode): void;
  updateSelectionStatusReal(): void;
  renderPreview(): void | Promise<void>;
  setSelAnchor(v: number | null): void;
  // the band leaves the keyboard cursor on its last intersecting tile; the
  // index is in tileRefs/focusKeys build order (see finalizeBand)
  setFocusIdx(v: number): void;
};

export const BAND_ID = "tfm-band";

let bandStart: { x: number; y: number } | null = null;

export const bandActive = (): boolean => bandStart !== null;

export const beginBand = (ev: { x: number; y: number; button: number }): void => {
  if (ev.button !== 0) return;
  bandStart = { x: ev.x, y: ev.y };
};

export const updateBandRect = (ctx: BandCtx, ev: { x: number; y: number }): void => {
  if (!bandStart) return;
  const b = ctx.byId(BAND_ID);
  if (!b) return;
  try {
    b.x = Math.min(bandStart.x, ev.x);
    b.y = Math.min(bandStart.y, ev.y);
    b.width = Math.abs(ev.x - bandStart.x) + 1;
    b.height = Math.abs(ev.y - bandStart.y) + 1;
    b.visible = true;
  } catch {}
};

export const finalizeBand = (ctx: BandCtx, ev: { x: number; y: number }): void => {
  const start = bandStart;
  bandStart = null;
  ctx.setSelAnchor(null);
  const b = ctx.byId(BAND_ID);
  if (b) {
    try {
      b.visible = false;
    } catch {}
  }
  if (!start) return;
  const x0 = Math.min(start.x, ev.x),
    y0 = Math.min(start.y, ev.y);
  const x1 = Math.max(start.x, ev.x),
    y1 = Math.max(start.y, ev.y);
  ctx.clearTileSelection();
  // tileRefs is in focusKeys/build order, so the iteration index IS the
  // keyboard-cursor index. Track the last intersecting tile: the band leaves
  // the cursor (and its extend anchor) there instead of on a stale pre-band
  // tile, or Enter/arrows act on a tile the band already replaced.
  let idx = -1;
  let lastHit = -1;
  const visible = ctx.visibleKeys?.() ?? null;
  ctx.tileRefs.forEach((refs, key) => {
    idx++;
    // off-window tiles have no mounted node; skip the DFS entirely
    if (visible && !visible.has(key)) return;
    const t = ctx.byId(refs.tileId);
    if (!t) return;
    // width/height carry OpenTUI's CssLike union; a mounted tile is always a
    // resolved number, so a percentage/auto miss means it never laid out
    const tx = t.screenX,
      ty = t.screenY,
      tw = typeof t.width === "number" ? t.width : 0,
      th = typeof t.height === "number" ? t.height : 0;
    if (tx < x1 + 1 && tx + tw > x0 && ty < y1 + 1 && ty + th > y0) {
      refs.selected = true;
      ctx.setTileVisual(key, TileVisual.Selected);
      lastHit = idx;
    }
  });
  ctx.setFocusIdx(lastHit);
  if (lastHit >= 0) ctx.setSelAnchor(lastHit);
  ctx.updateSelectionStatusReal();
  void ctx.renderPreview();
};

// modal menus kill any in-flight band so a stale rect can't commit later
export const cancelBand = (ctx: BandCtx): void => {
  bandStart = null;
  const b = ctx.byId(BAND_ID);
  if (b) {
    try {
      b.visible = false;
    } catch {}
  }
};

export const makeEntryMouseHandlers = (ctx: GridInputCtx) => {
  return (entry: { isDir: boolean }, key: string, idx: number) => {
    let lastClick = 0;

    const armDragPayload = (ev: TileMouseEvent, keys: ClipItem[], internal: boolean): void => {
      gridDrag.keys = keys;
      gridDrag.active = false;
      gridDrag.startX = ev.x;
      gridDrag.startY = ev.y;
      gridDrag.ctrl = internal;
    };

    // Nautilus behavior: right-click selects the tile unless it's already
    // part of the live multi-selection, then opens the context menu.
    const handleRightClick = (ev: TileMouseEvent): boolean => {
      if (ev.button !== 2) return false;
      if (!ctx.tileRefs.get(key)?.selected) {
        ctx.clearTileSelection();
        const ref = ctx.tileRefs.get(key);
        if (ref) {
          ref.selected = true;
          ctx.setTileVisual(key, TileVisual.Selected);
        }
        ctx.updateSelectionStatusReal();
        void ctx.renderPreview();
      }
      ctx.openContextMenu(ev.x, ev.y, "", ctx.fileEntriesFor(key, entry.isDir, ev.x, ev.y));
      return true;
    };

    const handleDoubleClick = (ev: TileMouseEvent): boolean => {
      // a modifier means toggle (ctrl) / range (shift/alt), never open: two
      // fast ctrl-clicks must not launch the file. Don't touch lastClick, so
      // the modified press leaves the double-click clock as it was.
      const mods = ev.modifiers ?? {};
      if (mods.ctrl || mods.shift || mods.alt) return false;
      const now = Date.now();
      if (now - lastClick >= ctx.dblClickMs()) {
        lastClick = now;
        return false;
      }
      if (entry.isDir && !(isDarwin() && isAppBundle(key))) ctx.navigate(key);
      else ctx.openFileDefault(key);
      lastClick = 0;
      return true;
    };

    // ctrl+click (no movement): toggle membership — coexists with ctrl+drag
    // which still means internal move once the drag threshold trips.
    // The toggle itself is DEFERRED to mouseup: applying it here unselected
    // the pressed tile, so ctrl+dragging a selected file moved 0 items and
    // rubber-band + ctrl+drag dropped the pressed file from the payload.
    const handleCtrlPress = (ev: TileMouseEvent): boolean => {
      if (!ev.modifiers?.ctrl) return false;
      const refs = ctx.tileRefs.get(key);
      const wasSelected = !!refs?.selected;
      gridDrag.pendingKey = key;
      gridDrag.pendingState = !wasSelected;
      ctx.updateSelectionStatusReal();
      void ctx.renderPreview();
      armDragPayload(ev, wasSelected ? ctx.selPaths() : [...ctx.selPaths(), { path: key, isDir: entry.isDir }], true);
      ctx.log(`ctrl mousedown ${key} wasSel=${wasSelected} provisional=${gridDrag.keys?.length ?? 0}`);
      return true;
    };

    // shift+click / alt+click: range select. The anchor persists across
    // clicks so each alt+click re-extends from the SAME origin; plain and
    // ctrl clicks are what move/reset it.
    const handleRangePress = (ev: TileMouseEvent): boolean => {
      const mods = ev.modifiers ?? {};
      if (!(mods.shift || mods.alt)) return false;
      const anchor = ctx.getSelAnchor() ?? (ctx.getFocusIdx() >= 0 ? ctx.getFocusIdx() : 0);
      ctx.setSelAnchor(anchor);
      ctx.selectRange(anchor, idx);
      // the keyboard extend endpoint must follow the clicked tile, or the next
      // shift+arrow extends from a stale focusIdx and collapses the range
      ctx.setFocusIdx(idx);
      ctx.updateSelectionStatusReal();
      void ctx.renderPreview();
      armDragPayload(ev, ctx.selPaths(), false);
      return true;
    };

    const handlePlainPress = (ev: TileMouseEvent): void => {
      const prevSel = ctx.selPaths();
      const wasSelected = !!ctx.tileRefs.get(key)?.selected;
      ctx.clearTileSelection();
      ctx.setSelAnchor(idx);
      ctx.setFocusIdx(idx);
      const ref = ctx.tileRefs.get(key);
      if (ref) {
        if (wasSelected && prevSel.length > 1) {
          for (const item of prevSel) {
            const itemRef = ctx.tileRefs.get(item.path);
            if (itemRef) {
              itemRef.selected = true;
              ctx.setTileVisual(item.path, TileVisual.Selected);
            }
          }
        } else {
          ref.selected = true;
          ctx.setTileVisual(key, TileVisual.Selected);
        }
      }
      ctx.updateSelectionStatusReal();
      void ctx.renderPreview();
      armDragPayload(ev, wasSelected && prevSel.length > 1 ? prevSel : [{ path: key, isDir: entry.isDir }], false);
      ctx.log(
        `tile mousedown ${key} wasSel=${wasSelected} prevN=${prevSel.length} -> keys=${gridDrag.keys?.length ?? 0} ctrl=${gridDrag.ctrl}`,
      );
    };

    // fallback drag (no-mouse terminals): a long-press picks up the live
    // selection and arms the EXISTING drop pipeline, so the next folder click
    // moves it. No pointer grab, no hover — the timer IS the affordance.
    // The seam is a getter (the capability decision is built AFTER the grid,
    // in wireDnd) and is null on SGR/OSC-72 terminals.
    const armFallbackDrag = (): void => {
      const fd = ctx.fallbackDrag?.();
      if (!fd || gridDrag.fallback) return;
      const ms = fd.pickupMs();
      gridDrag.fallback = false;
      fallbackDrag.keys = null;
      fallbackDrag.timer = setTimeout(() => {
        fallbackDrag.timer = null;
        // a pickup is not a click: the deferred ctrl-toggle must not fire
        gridDrag.pendingKey = null;
        fallbackDrag.keys = ctx.selPaths();
        gridDrag.fallback = true;
        ctx.setStatusMsg(
          `Picked up ${fallbackDrag.keys?.length ?? 0} item${(fallbackDrag.keys?.length ?? 0) === 1 ? "" : "s"} — click a folder to move`,
        );
      }, ms);
    };
    const cancelFallbackDrag = (): void => {
      if (fallbackDrag.timer) {
        clearTimeout(fallbackDrag.timer);
        fallbackDrag.timer = null;
      }
      fallbackDrag.keys = null;
      gridDrag.fallback = false;
    };

    // mouseup / drag-end without a drop: commit a deferred ctrl-toggle, then
    // schedule the shared cleanup (a real drop overwrites the status first).
    const releasePress = (why: string): void => {
      if (!gridDrag.keys) return;
      ctx.log(`tile ${why} -> cleanup scheduled`);
      commitPendingCtrlToggle(ctx);
      scheduleDragCleanup(ctx);
    };

    // first motion past the threshold turns the press into an internal drag:
    // the click-toggle never happened, so select the payload for real.
    const tripDrag = (): void => {
      gridDrag.active = true;
      gridDrag.pendingKey = null; // it became a drag — the click-toggle never happened
      // payload tiles must actually be selected or the visual state lies
      for (const dragged of gridDrag.keys ?? []) {
        const ref = ctx.tileRefs.get(dragged.path);
        if (ref && !ref.selected) {
          ref.selected = true;
          ctx.setTileVisual(dragged.path, TileVisual.Selected);
        }
      }
      ctx.log(`internal drag start n=${gridDrag.keys?.length ?? 0}`);
      ctx.setPointer?.("grabbing");
      ctx.setStatusMsg(`Dragging ${gridDrag.keys?.length ?? 0} item${gridDrag.keys?.length === 1 ? "" : "s"}…`);
    };

    return {
      onMouseDown: (ev: TileMouseEvent) => {
        // fallback drag (no-mouse terminals): a pickup is armed by a
        // long-press, so the NEXT press on a folder IS the drop. Treat it
        // like a tile drop instead of a new press — otherwise the new press
        // would clear the selection and re-arm the pickup timer.
        if (gridDrag.fallback) {
          if (entry.isDir) {
            ctx.log(`fallback drop onto ${key}`);
            const keys = gridDrag.keys;
            gridDrag.keys = null; // clears the fallback's too (see the setter)
            gridDrag.fallback = false;
            if (keys?.length) {
              void ctx.moveInto(
                key,
                keys.filter((item) => item.path !== key),
              );
            }
          } else {
            // a press on a file (or the same tile) while a pickup is armed
            // cancels it — there is no drag surface to drop onto
            cancelFallbackDrag();
          }
          return;
        }
        try {
          ev.stopPropagation?.();
        } catch {}
        ctx.focusPane?.();
        ctx.blurTerminal?.();
        // the mouse takes the keyboard back from the sidebar
        ctx.blurSidebar?.();
        ctx.closeFileMenu();
        const rk = ctx.renameEditKey();
        if (rk && rk !== key) ctx.finishInlineRename(false);
        if (handleRightClick(ev)) return;
        // the ctrl modifier decides internal vs external for drags
        // (see the OSC 72 offer handler)
        if (handleDoubleClick(ev)) return;
        if (handleCtrlPress(ev)) return;
        if (handleRangePress(ev)) return;
        handlePlainPress(ev);
        // fallback drag (no-mouse terminals): a long-press picks up the
        // selection and arms the EXISTING drop pipeline, so the next folder
        // click moves it. No pointer grab, no hover — the timer IS the
        // affordance. Cancelled on any release so a plain click stays a click.
        armFallbackDrag();
      },
      onMouseUp: () => {
        releasePress("mouseup");
        cancelFallbackDrag();
      },
      onMouseDragEnd: () => {
        releasePress("dragend");
        cancelFallbackDrag();
      },
      onMouseDrag: (ev: TileMouseEvent) => {
        if (!gridDrag.keys) return;
        const thr = ctx.dragThresholdCells?.() ?? 1;
        if (!gridDrag.active && (Math.abs(ev.x - gridDrag.startX) > thr || Math.abs(ev.y - gridDrag.startY) > thr)) {
          tripDrag();
        }
        if (gridDrag.active) updateDragGhost(ctx, ev.x, ev.y);
      },
      onMouseDrop: () => {
        // fallback drag (no-mouse terminals): the pickup is armed by a
        // long-press, so the click that lands on a folder IS the drop. The
        // same destination rule applies — the tile under the cursor. The
        // keys are read through gridDrag.keys (the getter merges fallback).
        const keys = gridDrag.keys;
        const dest = entry.isDir ? key : null;
        ctx.log(
          `tile drop keys=${keys?.length ?? -1}[${keys?.map((item) => item.path.split("/").pop()).join(",") ?? ""}] dest=${dest} isDir=${entry.isDir} fallback=${gridDrag.fallback}`,
        );
        if (gridDrag.fallback) {
          // fallback drag has no renderable-captured state to clear
          fallbackDrag.keys = null;
          gridDrag.fallback = false;
        } else {
          finishDragState(ctx);
        }
        // the cursor sits on a tile: re-apply its pointer after the central
        // default restore (a pane-background drop keeps default)
        ctx.setPointer?.("pointer");
        if (keys && dest && entry.isDir)
          void ctx.moveInto(
            dest,
            keys.filter((item) => item.path !== dest),
          );
      },
      onMouseOver: () => {
        if (gridDrag.active || gridDrag.fallback) {
          const keys = gridDrag.keys;
          const draggingSelf = !!keys?.some((item) => item.path === key);
          if (entry.isDir && !draggingSelf) {
            ctx.log(`hover target set ${key}`);
            gridDrag.dropTarget = key;
            ctx.setTileVisual(key, TileVisual.Selected);
            ctx.setPointer?.("grabbing");
          } else {
            ctx.setPointer?.("not-allowed");
          }
          return;
        }
        // the pointer is an affordance (draggable/clickable), not a highlight:
        // it sets/restores even on selected tiles, which skip the paint below
        ctx.setPointer?.("pointer");
        const refs = ctx.tileRefs.get(key);
        if (refs?.selected) return;
        if (ctx.hoverAnim) ctx.hoverAnim(key, true);
        else ctx.setTileVisual(key, TileVisual.Hover);
      },
      onMouseOut: () => {
        if (gridDrag.active) {
          if (gridDrag.dropTarget === key) {
            gridDrag.dropTarget = null;
            ctx.setTileVisual(key, TileVisual.Rest);
          }
          ctx.setPointer?.("grabbing");
          return;
        }
        ctx.setPointer?.("default");
        const refs = ctx.tileRefs.get(key);
        if (refs?.selected) return;
        if (ctx.hoverAnim) ctx.hoverAnim(key, false);
        else ctx.setTileVisual(key, TileVisual.Rest);
      },
    };
  };
};
