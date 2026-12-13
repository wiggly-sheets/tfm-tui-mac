// --- Grid row builders: the tile and list-row constructors, the window-row
// unit, and the thumbnail policy that decides which entries raster. Split out
// of ui-grid so the rebuild state machine stays readable; these builders are
// PURE w.r.t. that state (no gen counter, no signature, no reveal queue) —
// they only need the ctx seam, the selection and the derived id/geometry
// helpers, which is exactly what makeGridBuilders closes over once.
//
// The ctx type is a type-only import: this module and ui-grid import each
// other, and `import type` is erased (verbatimModuleSyntax), so there is no
// runtime cycle. ---

import { Box, Text } from "@opentui/core";
import { errMessage } from "../lib/uiutil";
import { readlinkSync, statSync } from "node:fs";
import path from "node:path";
import { fileIconFor, fileIsImage, fileIsVideo } from "../fs/filetype";
import type { Entry } from "../fs/listing";
import { fmtBytes, pad2 } from "../fs/propsinfo";
import { FILE_GLYPH, glyph } from "./glyphs";
import { canThumbVideo, THUMB_MAX_BYTES } from "./icons";
import { fit, sidePadDelta } from "./style";
import type { GridCtx } from "./ui-grid-types";
import type { IconSpec, SlotElement } from "./ui-slots";
import type { MaybeNode } from "../lib/node-like";
import { visibleTileCap } from "./ui-grid-window";

// does this entry currently raster a thumbnail (mirrors thumbPlanFor's
// useThumb)? 0-byte / oversize files and videos without ffmpeg never do.
const thumbEligible = (e: Entry): boolean => {
  if (e.isDir) return false;
  const wants = fileIsImage(e.name) || (fileIsVideo(e.name) && canThumbVideo());
  if (!wants) return false;
  const size = e.size;
  return size !== undefined && size > 0 && size <= THUMB_MAX_BYTES;
};

// stats-only fast-path guard: an in-place edit to a thumbnailed image/video
// must still take the full rebuild — its raster cache keys on mtime/size and
// the fast path pushes no thumb jobs (stale photo until the next rebuild).
// Compares eligibility too: a file crossing INTO or OUT OF the rasterizable
// range (truncated to 0, grown past the cap) changed which raster belongs on
// screen, so it must rebuild in BOTH directions. Order/length drift is the
// structural signature's job, not this one's.
export const thumbStatsChanged = (prev: Entry[] | null, next: Entry[]): boolean => {
  if (!prev || prev.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    const n = next[i];
    const p = prev[i];
    if (n === undefined || p === undefined) continue;
    const nEligible = thumbEligible(n);
    if (nEligible !== thumbEligible(p)) return true;
    if (!nEligible) continue;
    // a link's listing stats are lstat link-own: retargeting it changes
    // neither size nor mtime, so an eligible link (either side) always
    // rebuilds — the drain probe follow-stats the target afresh.
    if (n.isLink || p.isLink) return true;
    if (p.size !== n.size || p.mtimeMs !== n.mtimeMs) return true;
  }
  return false;
};

// Per-entry signature parts for the grid repaint gate (ui-grid entryParts):
// name + link-own size/mtime first, then — for links only (rare, so the
// extra syscalls stay bounded) — the readlink target, the FOLLOW stat's
// isDirectory bit, and for thumb-eligible links also its size/mtime.
// Entry stats are lstat link-own, so a retarget or a target edit changes
// neither: without these suffixes the sig early-out in ui-grid fires
// before the thumbStatsChanged gate below ever runs, and the stale
// label/thumbnail survive. The dir bit catches a target flipping
// file<->dir at the SAME path string (same readlink, same lstat stats),
// which entryStructParts would see via isDir but never gets to compare.
// try/catch keeps a vanished link at the plain format.
export const entrySigParts = (list: Entry[], keyFor: (e: Entry) => string): string[] =>
  list.map((e) => {
    let part = `${e.name}\u0000${e.size ?? ""}\u0000${e.mtimeMs ?? ""}`;
    if (e.isLink) {
      const key = keyFor(e);
      let target = "";
      try {
        target = readlinkSync(key);
      } catch {}
      part += `\u0000${target}`;
      const eligible = thumbEligible(e);
      let follow = "";
      let followDir = "";
      try {
        const st = statSync(key);
        followDir = st.isDirectory() ? "1" : "0";
        if (eligible) follow = `${st.size}\u0000${st.mtimeMs}`;
      } catch {}
      if (eligible) part += `\u0000${follow}`;
      part += `\u0000${followDir}`;
    }
    return part;
  });

// Structural sig parts (ui-grid structParts): name+isDir, plus the readlink
// target for links — the row label shows the target basename, so a retarget
// is structural even when name/isDir/stats all match; without it a retarget
// lands in the stats-only fast path and the stale label survives.
export const entryStructParts = (list: Entry[], keyFor: (e: Entry) => string): string[] =>
  list.map((e) => {
    let part = `${e.name}\u0000${e.isDir ? 1 : 0}`;
    if (e.isLink) {
      let target = "";
      try {
        target = readlinkSync(keyFor(e));
      } catch {}
      part += `\u0000${target}`;
    }
    return part;
  });

// --- thumbnail plan: image/video entries get an empty slot until the
// async raster lands (no icon->photo swap). Videos need ffmpeg for the
// frame extract — without it they keep their icon. Files over the byte
// cap keep their icon too (25 MiB of pixels is never worth the spawn). ---
const thumbPlanFor = (
  entry: Entry,
  key: string,
): {
  isVideo: boolean;
  stat: { size: number; mtimeMs: number } | null;
  useThumb: boolean;
  // when true the caller reserves an empty thumbnail slot and pushes a job
  // whose stat is fetched lazily by the drain (the synchronous statSync per
  // thumbnail-eligible tile used to block the build phase — 500-image folder
  // = 500 sync fs calls during paint). Links always probe: their entry stats
  // are link-own, but the raster reads target pixels.
  probe?: string;
} => {
  const isVideo = !entry.isDir && fileIsVideo(entry.name);
  const wantsThumb = !entry.isDir && (fileIsImage(entry.name) || (isVideo && canThumbVideo()));
  if (!wantsThumb) return { isVideo, stat: null, useThumb: false };
  // recursive-search entries (and sort-filled listDir rows) already carry
  // size/mtime — reuse them instead of a second stat per thumbnail.
  if (!entry.isLink && entry.size !== undefined && entry.mtimeMs !== undefined) {
    const size = entry.size;
    if (typeof size === "number" && size > 0 && size <= THUMB_MAX_BYTES)
      return { isVideo, stat: { size, mtimeMs: entry.mtimeMs ?? 0 }, useThumb: true };
    // oversize/zero: keep the icon, no job
    return { isVideo, stat: null, useThumb: false };
  }
  // links, or rows without stats: reserve the slot, probe in the drain.
  // The byte cap is applied there too (a statSync here would block the build).
  return { isVideo, stat: null, useThumb: true, probe: key };
};

// list-row link badge: `name → target` with the target's basename (the full
// readlink rarely fits the name column; `ls -l` stays one shell away for the
// whole path). Pure for tests; the builder supplies the readlink. Grid tiles
// keep the bare name by design — one truncated line fits no `→ target`.
export const linkRowLabel = (name: string, targetBase: string, max: number): string => {
  const full = `${name} → ${targetBase}`;
  return fit(full, max);
};

// short modified-date for the list view's date column (and the stats-only
// in-place repaint in ui-grid, which must format identically). The current
// year is cached for an hour: `new Date()` per row is one Date allocation per
// visible row per repaint, and the wall clock can't change year inside the
// window. The row's own Date is still needed for month/day/time.
let curYear = 0;
let curYearAt = 0;
const currentYear = (): number => {
  const now = Date.now();
  if (curYearAt === 0 || now - curYearAt > 3_600_000) {
    curYear = new Date(now).getFullYear();
    curYearAt = now;
  }
  return curYear;
};
export const fmtDateShort = (ms?: number): string => {
  if (!ms) return "-";
  const d = new Date(ms);
  return d.getFullYear() === currentYear()
    ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

// The loading placeholder's single TEXT node (see buildLoadingPane). Per-pane
// because dual pane can hold two placeholders at once and findDescendantById
// returns the FIRST match — a shared id would tick the wrong pane's spinner.
export const loadingNodeId = (tilePrefix: string): string => `${tilePrefix}loading`;

export const makeGridBuilders = (ctx: GridCtx) => {
  const { selection } = ctx;
  const tilePrefix = (): string => ctx.tileIdPrefix;
  const availW = (): number => ctx.availW();

  // list-view row density, clamped to what the builders can render
  const rowH = (): number => Math.min(3, Math.max(1, ctx.listRowH()));

  const entryKey = (entry: Entry): string => entry.abs ?? path.join(ctx.state.cwd, entry.name);

  // Windowed mode registers a minimal ref for EVERY entry up front: the full
  // tileRefs map is the selection's contract (selectAll/band/status/selPaths
  // iterate it window-blind). setTileVisual no-ops on an id that is not
  // mounted, so off-window refs hold state without costing nodes; building a
  // row overwrites its ref with the live node data (Map.set keeps order).
  const registerRef = (entry: Entry, idx: number): void => {
    const dim = entry.name.startsWith(".");
    const colors = ctx.colors();
    const tileId = `${tilePrefix()}${idx}`;
    // one key resolve per entry: this runs for EVERY row on every rebuild, and
    // path.join is not free on a 20k folder
    const key = entryKey(entry);
    // preserve a selection set while the ref existed (window slides re-register
    // WITHOUT the full render's prevSel snapshot — the flag must survive)
    const prevSel = selection.tileRefs.get(key)?.selected ?? false;
    selection.tileRefs.set(key, {
      selected: prevSel,
      baseFg: dim ? colors.sidebarFgMuted : colors.sidebarFg,
      tileId,
      labelId: `${tileId}-label`,
      isDir: entry.isDir,
    });
  };

  const buildEmptyPane = (icon: string, lines: string[]): void => {
    const { aspect } = ctx.cellMetrics();
    const iconCells = 8;
    const slotW = Math.max(1, Math.round(aspect * iconCells));
    const paneH = Math.max(8, ctx.termH() - 3);
    const scroller = ctx.scroller();
    const pane = Box(
      {
        width: "100%",
        height: paneH,
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: ctx.transparentForce() ? "transparent" : ctx.colors().bg,
      },
      ctx.makeIconSlot(icon, [{ fg: ctx.colors().sidebarFgMuted, bg: ctx.colors().bg }], iconCells).el,
      Box({ height: 1 }),
      ...lines.map((content, i) => Text({ content, fg: i === 0 ? ctx.colors().sidebarFgMuted : ctx.colors().divider })),
      Box({ width: slotW, height: 0 }),
    );
    // pre-boot (or a fake without a scroller) leaves the pane unmounted
    scroller?.content.add(pane);
  };

  // [ui] loading-delay-ms placeholder: shown when a listing takes longer than
  // the delay instead of leaving the PREVIOUS folder's tiles on screen (which
  // reads as a frozen app). Deliberately the cheapest possible pane — one Box +
  // one Text, NO icon slot (no raster spawn, no asset, no dependency on the
  // graphics protocol) — because it paints exactly while we wait on IO. The id
  // lives on the TEXT node (boxes have no .content) so the spinner tick can
  // rewrite it in place via setTextOnId.
  const buildLoadingPane = (line: string): void => {
    const paneH = Math.max(8, ctx.termH() - 3);
    const scroller = ctx.scroller();
    const pane = Box(
      {
        width: "100%",
        height: paneH,
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: ctx.transparentForce() ? "transparent" : ctx.colors().bg,
      },
      Text({ id: loadingNodeId(tilePrefix()), content: line, fg: ctx.colors().sidebarFgMuted }),
    );
    scroller?.content.add(pane);
  };

  // Archive folder view: ONE header row above the listing naming the container
  // and the inner path (the pane's cwd is an archive location — see
  // app/archive-nav). It is a SIBLING of `inner` inside the scroller, so the
  // windowed child contract ([pad-top, rows, pad-bottom]) is untouched.
  const buildArchiveHeader = (label: string): SlotElement =>
    Box(
      { id: `${tilePrefix()}archive-header`, width: "100%", height: 1 },
      Text({ content: ` ${label}`, fg: ctx.colors().sidebarFgMuted }),
    );

  // Box()/Text() hand back a concrete Renderable; setTileVisual reads/writes
  // through the structural NodeLike view of it. ONE crossing point, so the cast
  // cannot spread (it was three inline `as unknown as MaybeNode`).
  const asNode = (n: SlotElement): MaybeNode => n as MaybeNode;

  // ONE icon/thumbnail slot path for tiles AND list rows: the slot a raster
  // paints into, the icon spec setTileVisual re-states, and the drain job that
  // fills it. Both builders used to spell this out twice (and the 9-field job
  // literal drifted with it).
  const makeEntrySlot = (
    entry: Entry,
    key: string,
    dim: boolean,
    wCells: number,
    hCells: number,
    inViewport: boolean,
  ): { slotId: string; iconSpec: IconSpec | undefined; useThumb: boolean; el: SlotElement } => {
    const { isVideo, stat, useThumb, probe } = thumbPlanFor(entry, key);
    let slotId: string;
    let iconSpec: IconSpec | undefined;
    let el: SlotElement;
    if (useThumb) {
      slotId = ctx.nextIconId();
      el = Box({ id: slotId, width: wCells, height: hCells, flexDirection: "row", justifyContent: "center" });
    } else {
      const s = ctx.makeIconSlot(
        entry.isDir ? "folder" : fileIconFor(entry.name),
        selection.tileStates(dim),
        hCells,
        0,
      );
      slotId = s.slotId;
      iconSpec = s.spec;
      el = s.el;
    }
    if (stat || probe) {
      ctx.pushThumbJob({
        slotId,
        path: key,
        mtimeMs: stat?.mtimeMs ?? 0,
        size: stat?.size ?? 0,
        wCells,
        hCells,
        vector: entry.name.toLowerCase().endsWith(".svg"),
        video: isVideo,
        visible: inViewport,
        probe,
        fallbackGlyph: glyph[fileIconFor(entry.name)] ?? FILE_GLYPH,
      });
    }
    return { slotId, iconSpec, useThumb, el };
  };

  const buildTile = (aspect: number, entry: Entry, idx: number, inViewport: boolean): SlotElement => {
    // --- grid tile: icon/thumbnail slot + name label, regs in tileRefs ---
    const TILE_W = ctx.tileW();
    const TILE_H = ctx.tileH();
    const ICON_CELLS_H = ctx.iconCells();
    const colors = ctx.colors();

    const key = entryKey(entry);
    const tileId = `${tilePrefix()}${idx}`;
    const labelId = `${tileId}-label`;
    const tile = Box({
      id: tileId,
      width: TILE_W,
      height: TILE_H,
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "flex-start",
      ...ctx.entryMouseHandlers(entry, key, idx),
    });

    const dim = entry.name.startsWith(".");
    const baseFg = dim ? colors.sidebarFgMuted : colors.sidebarFg;
    // Ordinary icons keep their compact physical-square slot. A thumbnail's
    // REAL destination is the tile's rectangular content area: the old
    // square-pixel icon box made `fit` contain the source inside an invented
    // 1:1 frame, so wide/portrait images looked tiny and crop/stretch did not
    // fill the tile. One cell of inset on each side keeps neighbouring tiles
    // visually separate.
    const iconSlotW = Math.max(1, Math.round(aspect * ICON_CELLS_H));
    const thumbSlotW = Math.max(1, TILE_W - 2);

    const {
      slotId,
      iconSpec,
      useThumb,
      el: iconSlotEl,
    } = makeEntrySlot(entry, key, dim, thumbSlotW, ICON_CELLS_H, inViewport);
    const maxLabelLines = Math.max(1, TILE_H - ICON_CELLS_H);
    // global wrap mode ([ui] wrap-mode, also drives preview bodies): labels
    // wrap in char/word modes, truncate with … in none. Filenames are
    // single runs, so word mode hard-slices them edge-to-edge like char
    // (names with spaces break at the spaces instead).
    const labelWrap = ctx.wrapMode() === "none" ? null : ctx.wrapMode();
    const wrapOn = labelWrap !== null && entry.name.length > TILE_W - 2 && maxLabelLines > 1;
    // Hover lift moves only the hovered tile, by one cell, and only when it
    // has room: up/down need one vertical spare row (a wrapped label consumes
    // them all, so vertical lifts stay off there), left/right need one
    // horizontal spare cell. "Up" reserves one top row at build (the icon
    // starts one row lower, the lift lands exactly on the tile top): image
    // rasters clip at the scroller viewport, so an unreserved up-lift cut off
    // the top-row icons. down/left/right stay inside the tile and reserve
    // nothing; with the feature off the layout is byte-identical.
    const liftOpts = ctx.hoverLiftOpts();
    const liftDir = liftOpts?.direction ?? "up";
    const liftSpareV = TILE_H - ICON_CELLS_H - 1;
    const slotW = useThumb ? thumbSlotW : iconSlotW;
    const liftSpareH = TILE_W - slotW;
    const hoverLift =
      (liftOpts?.enabled ?? false) &&
      (liftDir === "up" || liftDir === "down" ? !wrapOn && liftSpareV >= 1 : liftSpareH >= 1);
    const tileBox = Box(
      {
        width: slotW,
        height: ICON_CELLS_H,
        flexDirection: "row",
        justifyContent: "center",
        marginTop: hoverLift && liftDir === "up" ? 1 : 0,
      },
      iconSlotEl,
    );
    tile.add(tileBox);

    const label = entry.name.length > TILE_W - 2 ? `${entry.name.slice(0, TILE_W - 5)}…` : entry.name;
    // No parity padding here: odd lengths floor a half cell left (Yoga, same
    // as the native floor for wrapped lines) and that uniform lean is the
    // final state. A leading space was tried — it flips odds to a half cell
    // right, but only single-line names can take it (wrapped lines break
    // inside native code), leaving short names leaning right while long
    // names lean left. Mixed reads worse than uniform.
    // Off (none) = today's single cut line.
    const labelText = Text({
      id: labelId,
      content: wrapOn ? entry.name : label,
      fg: baseFg,
      // wrapped lines center under the (centered) icon: the label box is
      // TILE_W-2 wide but flush-left text read as "icon right of the name"
      textAlign: "center",
      ...(wrapOn && labelWrap ? { width: TILE_W - 2, height: maxLabelLines, truncate: true, wrapMode: labelWrap } : {}),
    });
    tile.add(labelText);

    selection.tileRefs.set(key, {
      iconSpec,
      iconSlotId: slotId,
      // survive window slides (the builder re-registers refs on every build;
      // the full render's prevSel restore runs after and is still authoritative)
      selected: selection.tileRefs.get(key)?.selected ?? false,
      baseFg,
      tileId,
      labelId,
      isDir: entry.isDir,
      renameWidth: TILE_W - 2,
      hoverLift,
      // cache the resolved DOM nodes so setTileVisual skips its 3 ctx.byId
      // walks per tile (10k-folder selectAll used to do 30k tree traversals)
      tileNode: asNode(tile),
      labelNode: asNode(labelText),
      slotNode: asNode(iconSlotEl),
    });

    return tile;
  };

  // --- list view rows: icon | name | size | modified, all sharing tile mouse
  // behavior via entryMouseHandlers; ids reuse the tfm-tile- prefix so
  // setTileVisual / band select / rename-in-place work unchanged ---
  const buildListRow = (entry: Entry, idx: number, inViewport: boolean): SlotElement => {
    const colors = ctx.colors();
    // density knob [ui] list-row-height: 1 = compact, icon scales with height
    const h = rowH();
    const { aspect } = ctx.cellMetrics();
    const key = entryKey(entry);
    const rowId = `${tilePrefix()}${idx}`;
    const labelId = `${rowId}-label`;
    const dim = entry.name.startsWith(".");
    const baseFg = dim ? colors.sidebarFgMuted : colors.sidebarFg;
    const row = Box({
      id: rowId,
      width: "100%",
      height: h,
      flexDirection: "row",
      alignItems: "center",
      columnGap: 1,
      paddingLeft: 1,
      paddingRight: 1,
      ...ctx.entryMouseHandlers(entry, key, idx),
    });
    // fixed chrome: 2 padding + gaps + size + date + slack; the icon is
    // `aspect * h` cells wide and eats into the flexible name column
    const iconW = Math.max(1, Math.round(aspect * h));

    // image/video rows get thumbnails like grid tiles (hCells passed
    // explicitly — the drain default is the grid's ICON_CELLS_H, not the
    // list-row-height knob).
    const { slotId, iconSpec, el: slotEl } = makeEntrySlot(entry, key, dim, iconW, h, inViewport);
    row.add(slotEl);
    const listW = Math.max(20, availW() - sidePadDelta(ctx.uiStyle()));
    const nameMax = Math.max(12, listW - 27 - iconW);
    let label = fit(entry.name, nameMax);
    if (entry.isLink) {
      // readlink runs per link row only (links are rare); a vanished link
      // keeps its bare name instead of throwing the row into a placeholder
      try {
        const t = readlinkSync(key);
        label = linkRowLabel(entry.name, path.basename(t) || t, nameMax);
      } catch {}
    }
    row.add(Text({ id: labelId, content: label, fg: baseFg }));
    row.add(Box({ flexGrow: 1 }));
    // ids live on the TEXT nodes (boxes have no .content): stats-only ticks
    // repaint these two cells in place via ctx.setTextOnId, no row rebuild
    row.add(
      Text({
        id: `${rowId}-size`,
        content: entry.isDir ? "" : fmtBytes(entry.size ?? 0).padStart(9),
        fg: colors.sidebarFgMuted,
      }),
    );
    row.add(Text({ id: `${rowId}-date`, content: fmtDateShort(entry.mtimeMs), fg: colors.sidebarFgMuted }));
    selection.tileRefs.set(key, {
      iconSpec,
      iconSlotId: slotId,
      selected: selection.tileRefs.get(key)?.selected ?? false,
      baseFg,
      tileId: rowId,
      labelId,
      isDir: entry.isDir,
      // The inline editor follows the list's name column. It must not inherit
      // [ui] tile-width, which only describes grid tiles.
      renameWidth: nameMax,
    });
    return row;
  };

  // ONE window-row unit: a grid row Box (holding up to `cols` tiles) or, in
  // list view, the row-tile itself. Indices are ALWAYS absolute so ids,
  // mouse-handler idx and the thumb-ranking viewport stay aligned with the
  // full tileRefs order across slides. A throwing row (adversarial name, bad
  // stat) degrades to an empty placeholder — never a blank grid: buildInner
  // runs AFTER clearGrid, so a throw here used to strand an empty scroller
  // on every tick and every restart for that folder.
  const buildRow = (
    entries: Entry[],
    isList: boolean,
    cols: number,
    rowHgt: number,
    visFirst: number,
    r: number,
  ): SlotElement => {
    try {
      return buildRowInner(entries, isList, cols, rowHgt, visFirst, r);
    } catch (err) {
      ctx.log(`grid: row ${r} skipped: ${errMessage(err)}`);
      // same id + height as the real row so the windowed child-index contract
      // ([pad-top, r0..r1, pad-bottom]) and content height stay exact
      return Box({ id: isList ? `${tilePrefix()}${r}` : `${tilePrefix()}row-${r}`, height: rowHgt });
    }
  };
  const buildRowInner = (
    entries: Entry[],
    isList: boolean,
    cols: number,
    rowHgt: number,
    visFirst: number,
    r: number,
  ): SlotElement => {
    const { aspect } = ctx.cellMetrics();
    const visWin = visibleTileCap(ctx.termH(), rowHgt, cols);
    const inViewport = (i: number): boolean => i >= visFirst && i < visFirst + visWin;
    if (isList) {
      // missing entry throws so buildRow degrades the row to its placeholder
      // (same outcome as before, without asserting non-null)
      const e = entries[r];
      if (e === undefined) throw new Error(`grid: row ${r} has no entry`);
      return buildListRow(e, r, inViewport(r));
    }
    const row = Box({ id: `${tilePrefix()}row-${r}`, height: rowHgt, flexDirection: "row" });
    for (let i = r * cols; i < Math.min((r + 1) * cols, entries.length); i++) {
      const e = entries[i];
      if (e === undefined) continue;
      row.add(buildTile(aspect, e, i, inViewport(i)));
    }
    return row;
  };

  // rows (and, in windowed mode, the pads) into a fresh `inner` container.
  // Windowed child layout is a FIXED contract the slide relies on:
  // [pad-top, row r0, ..., row r1, pad-bottom] — pads always exist (a height
  // of 0 collapses them), so row r lives at child index 1+(r-r0) and the
  // content height stays EXACT across slides (no scrollTop clamp). The full
  // (non-windowed) build keeps the old pad-less shape.
  const buildInner = (
    entries: Entry[],
    isList: boolean,
    cols: number,
    rowHgt: number,
    rows: number,
    r0: number,
    r1: number,
    visFirst: number,
    pads: boolean,
  ): SlotElement => {
    const inner = Box({ id: `${tilePrefix()}inner`, width: "100%", flexDirection: "column" });
    if (pads) inner.add(Box({ id: `${tilePrefix()}pad-top`, height: r0 * rowHgt }));
    for (let r = r0; r <= r1; r++) inner.add(buildRow(entries, isList, cols, rowHgt, visFirst, r));
    if (pads) inner.add(Box({ id: `${tilePrefix()}pad-bottom`, height: (rows - 1 - r1) * rowHgt }));
    return inner;
  };

  return {
    tilePrefix,
    availW,
    rowH,
    entryKey,
    registerRef,
    buildEmptyPane,
    buildLoadingPane,
    buildArchiveHeader,
    buildTile,
    buildListRow,
    buildRow,
    buildInner,
  };
};
