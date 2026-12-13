// --- Icon slots / thumbnails / modal scrim ---
// Widget-extraction seam (see ui-dialogs.ts for the template): build time
// queues a small glyph box via makeIconSlot; the async drain swaps in
// theme-tinted kitty rasters at exact cell pixels (resvg/rsvg-convert via
// ./icons). Thumbnail jobs share the same drain model. Kitty placements
// float above all cells, so while a modal is up every background slot falls
// back to a pre-darkened glyph (setScrim); rasters come back on close.
// Renderer/theme arrive via ctx getters — never capture geometry or colors.

import {
  Box,
  type CliRenderer,
  type ColorInput,
  ImageRenderable,
  type ImageFit,
  type ImageRenderProtocol,
  type MouseEvent,
  type TerminalCapabilities,
  Text,
} from "@opentui/core";
import { stat } from "node:fs/promises";
import { iconPng, brandPng, svgAspect, thumbPng, THUMB_MAX_BYTES } from "./icons";
import { swallow } from "../app/log";
import type { IconMode, IconStyle, Theme } from "../config/config";
import type { ThumbnailFitMode, TransparentBgMode } from "../config/config-schema";
import { applySurface, btnSurface, dimHex, iconTransparent, slotBg, type UiStyle } from "./style";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import { destroyChildren } from "../lib/uiutil";

export type IconState = { fg: string; bg: string };

// Icon raster indices shared by every slot. Three slot families share one
// index space:
// - select slots (tiles, sidebar rows): Rest/Hover/Selected (+ Cut for tiles)
// - toggle slots (star, crumbs, hover buttons): Off/On + HoverOffset
// - nav slots (back/fwd): Enabled/Disabled + HoverOffset (note: Enabled=0,
//   Disabled=1 — the inverse sense of a toggle, hence the separate helper)
export const IconStateIdx = { Rest: 0, Active: 1, Selected: 2, Cut: 3, HoverOffset: 2 } as const;

/** Toggle slot (off/on × normal/hover): star, crumbs, hover buttons, esc hint. */
export const toggleIconState = (on: boolean, hover: boolean): number =>
  (on ? IconStateIdx.Active : IconStateIdx.Rest) + (hover ? IconStateIdx.HoverOffset : 0);

/** Nav slot (enabled/disabled × normal/hover): back/fwd buttons. */
export const navIconState = (enabled: boolean, hover: boolean): number =>
  (enabled ? IconStateIdx.Rest : IconStateIdx.Active) + (hover ? IconStateIdx.HoverOffset : 0);

/** Select slot (rest/hover/selected): tiles, sidebar rows. */
export const selectIconState = (selected: boolean, hover: boolean): number =>
  selected ? IconStateIdx.Selected : hover ? IconStateIdx.Active : IconStateIdx.Rest;

// --- THE hover wiring for every mouse-driven button/row in the UI ---
// One implementation, because drift here is invisible until a user reports it:
// pages of widgets each hand-rolled their own pair and they disagreed.
//
// * Light up on `move`, clear on `out` — never `over`. OpenTUI fires
//   over/out only when the DEEPEST hit node changes, so (a) moving between a
//   button's own icon and its padding fires out→over, and (b) a rebuild under a
//   stationary cursor re-fires a synthetic "over" on the new node. Wiring the
//   highlight to "over" therefore desyncs from the real pointer; `move` bails
//   only on an actual pointer move and is the source of truth. The callbacks
//   still fire in the same event turn, so the out→move pair nets out to a
//   correctly-lit button before the frame renders — no flicker.
// * Guarded: the first move paints, the rest are no-ops. A bare
//   `onMouseMove: () => paint(true)` repaints every row in a list on every
//   pointer cell (an O(rows) full repaint per pixel).
// * Paint MUST cover both halves of a button: the baked raster state AND the
//   wrapper box surface. Opaque rasters bake their bg into the png, so a wrapper
//   that swaps only the raster leaves a stale square around it, while a wrapper
//   that swaps only the bg leaves the raster's own square on top; in glyph mode
//   the raster doesn't exist at all and only the wrapper bg can highlight.
//   See escHintBtn (ui-slots) for the reference implementation.
export const pointerOnly = (setPointer?: (style: PointerStyle) => void) => hoverEvents(() => {}, setPointer);

export const iconButton = (o: {
  id: string;
  slot: SlotElement;
  width?: number;
  surface: Record<string, unknown>;
  paint: (on: boolean) => void;
  setPointer?: (style: PointerStyle) => void;
  onMouseDown?: (ev: MouseEvent) => void;
}): SlotElement =>
  Box(
    {
      id: o.id,
      height: 1,
      width: o.width ?? 3,
      justifyContent: "center",
      ...o.surface,
      ...(o.onMouseDown ? { onMouseDown: o.onMouseDown } : {}),
      ...hoverEvents(o.paint, o.setPointer),
    },
    o.slot,
  );

// Text counterpart to iconButton: the shared 1-row label button (dialog /
// prompt / bulk-rename). Surface + paint stay caller-owned and live: dialog
// hover repaints by id from the CURRENT theme, so the paint closure reads
// ctx at hover time. No paint = pointer-only hover (prompt/bulk buttons
// carry no hover paint by design) — hoverEvents' guarded move still applies.
export const textButton = (o: {
  id: string;
  label: string;
  fg: string;
  onPick: () => void;
  surface?: Record<string, unknown>;
  paint?: (on: boolean) => void;
  setPointer?: (style: PointerStyle) => void;
}): ReturnType<typeof Box> =>
  Box(
    {
      id: o.id,
      height: 1,
      flexGrow: 1,
      flexDirection: "row",
      justifyContent: "center",
      ...o.surface,
      onMouseDown: (ev: MouseEvent) => {
        try {
          ev.stopPropagation?.();
        } catch {}
        o.onPick();
      },
      ...(o.paint ? hoverEvents(o.paint, o.setPointer) : pointerOnly(o.setPointer)),
    },
    Text({ content: o.label, fg: o.fg }),
  );

export const hoverEvents = (
  paint: (hover: boolean) => void,
  // mouse pointer shape alongside the paint: set on the guarded first move,
  // restored to default on out. Absent = paint only (the guarded flag is
  // what keeps per-pixel sweeps from spamming OSC 22).
  setPointer?: (style: PointerStyle) => void,
  pointer: PointerStyle = "pointer",
) => {
  let on = false;
  return {
    onMouseMove: (): void => {
      if (on) return;
      on = true;
      paint(true);
      setPointer?.(pointer);
    },
    onMouseOut: (): void => {
      if (!on) return;
      on = false;
      paint(false);
      setPointer?.("default");
    },
  };
};

// tty-guarded OSC 22 sink shared by every widget ctx: delegates exact
// styles, dedupes repeats (a drag sweep crosses hundreds of tiles — one OSC
// write, not N), and stays a silent no-op on the console where no shapes
// exist (gpm draws its own pointer). One instance per process (built in
// wireCore) keeps a single `last` across widget boundaries.
// Leaves are LAZY, enters are eager: a `default` restore waits a microtask
// and any re-enter first cancels it. Icon-edge crossings run out+move in one
// synchronous turn (the move bubbles from the raster child to the hovered
// wrapper), so an eager default would hit the compositor as flicker — the
// deferred leave collapses the pair to zero intermediate writes, while a
// genuine leave still flushes before any frame/macrotask can run.
export const makePointerSetter = (deps: {
  setMousePointer: (style: PointerStyle) => void;
  isTtyMode: () => boolean;
}): ((style: PointerStyle) => void) => {
  let last: PointerStyle | null = null;
  let pendingDefault = false;
  const emit = (style: PointerStyle): void => {
    last = style;
    try {
      if (!deps.isTtyMode()) deps.setMousePointer(style);
    } catch {}
  };
  return (style) => {
    if (style === "default") {
      if (last === "default") return;
      // a restore is already queued — don't disturb it (recording `default`
      // here without emitting would leave `last` ahead of the terminal)
      if (pendingDefault) return;
      // boot ground truth is default: record it without a write
      if (last === null) {
        last = "default";
        return;
      }
      pendingDefault = true;
      queueMicrotask(() => {
        // a same-turn re-enter clears pendingDefault first — the flush is
        // then a no-op instead of emitting a stale restore
        if (!pendingDefault) return;
        pendingDefault = false;
        if (last === "default") return;
        emit("default");
      });
      return;
    }
    pendingDefault = false;
    if (style === last) return;
    emit(style);
  };
};

export type IconSpec = {
  slotId: string;
  name: string;
  heightCells: number;
  states: IconState[];
  // slots that survive renderAll rebuilds (nav/search/sort) must derive fresh
  // state colors on every re-raster, or a runtime theme swap leaves them stale
  statesFactory?: () => IconState[];
  initialState: number;
  done?: boolean;
  // faithful brand art (the About logo): drains through brandPng (no fg tint)
  // instead of iconPng. States still carry fg/bg for the glyph fallback.
  faithful?: boolean;
};

// Whatever the widgets nest inside their Box()/Text() calls — which is exactly
// the row/slot builders' return type. Derived from Box()'s own children param
// instead of a hand-written union of the VNode instantiations in use, so a new
// construct (or a bare string child) keeps typechecking.
export type SlotElement = Parameters<typeof Box>[1];

// makeIconSlot's contract: the mountable element, the id the theme/scrim paths
// look it up by, and the spec setIconState later mutates.
export type IconSlotHandle = { el: SlotElement; slotId: string; spec: IconSpec };

export type ThumbJob = {
  slotId: string;
  path: string;
  mtimeMs: number;
  size: number;
  wCells: number;
  hCells?: number;
  bg?: string;
  vector: boolean;
  video?: boolean;
  fallbackGlyph: string;
  // foreground jobs (preview/props) jump ahead of the folder's grid-thumbnail
  // backlog instead of waiting FIFO behind it
  priority?: boolean;
  // inside the viewport at build time — non-visible jobs drain LAST (nautilus
  // moves visible files to the head of its IO queues for the same reason)
  visible?: boolean;
  // when set, size/mtime are unknown at build time (the entry's stats were
  // link-own or missing). The drain stat-probes the path before rasterizing;
  // a 0-byte or oversize file keeps its icon (no job). The probe result is
  // also used as the raster key, so a target edit re-rasters.
  probe?: string;
};

// drain order: priority > visible > off-screen backlog. Stable sort keeps push
// (display-row) order within each class, so the first screenful rasterizes
// top-to-bottom before anything further down the folder is even spawned.
export const thumbJobRank = (j: ThumbJob): number => (j.priority ? 0 : j.visible === false ? 2 : 1);

// Identity of the file a thumb job represents for a slot. pushThumbJob stores
// this per slot; a drain re-checks it after the raster to reject a job whose
// slot was rebuilt for a different file (the stale-thumbnail guard). Replaces
// the old generation bail, which dropped live jobs on the floor.
export const thumbJobKey = (j: ThumbJob): string =>
  [j.path, j.mtimeMs, j.size, j.wCells, j.hCells ?? "", j.vector ? 1 : 0, j.video ? 1 : 0].join("|");

// stat-probe a thumbnail-eligible path whose size/mtime were unknown at build
// time (links, or rows whose stats weren't filled). Returns null when the file
// is 0-byte, oversize, or unreadable — those keep their icon and push no job.
// Runs in the drain's worker pool (bounded concurrency), never on the build
// path: a synchronous statSync per tile froze the paint on image folders.
export const probeThumbStat = async (p: string): Promise<{ size: number; mtimeMs: number } | null> => {
  try {
    // stat (follows links): the raster reads TARGET pixels, so the job key must
    // be the target's stats — an edited target photo must re-raster. lstat
    // here would report the link's own bytes (usually 0) and key on the wrong
    // file, so the edited-target re-raster guard silently never fired.
    const st = await stat(p);
    if (!st.isFile()) return null;
    if (st.size <= 0 || st.size > THUMB_MAX_BYTES) return null;
    return { size: st.size, mtimeMs: st.mtimeMs ?? 0 };
  } catch {
    return null;
  }
};

// The global thumbnail policy maps to OpenTUI's fit vocabulary in ONE place.
// Every thumbnail source and every thumbnail surface uses this mapping.
export const thumbImageFit = (mode: ThumbnailFitMode): ImageFit => {
  switch (mode) {
    case "crop":
      return "cover";
    case "stretch":
      return "fill";
    case "fit":
      return "fit";
  }
};

// --- Image render protocol for tfm's own rasters -------------------------
// A raster may only be mounted where it TRULY draws; everywhere else the slot
// keeps its crisp Nerd Font glyph. OpenTUI's `"auto"` resolves sixel even on a
// terminal that never answered the pixel-size query (stable iTerm2, some
// multiplexer frontends), and the native sink then SKIPS a sixel placement
// whose pixel_width or pixel_height is 0 — it cannot size the raster — so the
// icon's cells get reserved for an image and painted with nothing (blank/tofu).
// `blocks` would stay visible (the native layer materializes it into unicode
// quadrant cells), but chunky art is worse than the glyph, so we dropped it:
//   * explicit user override (OPENTUI_IMAGE_PROTOCOL) → "auto", handed back to
//     OpenTUI untouched (which resolves it server-side and may itself downgrade
//     a sixel request to `blocks` when there are no pixel metrics);
//   * tmux → `null` (glyphs): OpenTUI refuses kitty placements under a
//     multiplexer (see resolveImageRenderProtocol) and sixel there is just as
//     unreliable, so keep the glyph;
//   * kitty → "kitty" (needs no pixel metrics);
//   * sixel WITH a reported resolution → "sixel";
//   * anything else → `null`, the "keep the glyph, do not raster" sentinel the
//     two mount sites below test for.
// Pure so the mapping is pinned without a renderer on the machine.
export const imageProtocolFor = (
  caps:
    | (Pick<TerminalCapabilities, "kitty_graphics" | "sixel" | "image_protocol"> & {
        // optional like the real field's sibling `image_protocol`: caps objects
        // built before this check (and the pure-function tests) omit it.
        multiplexer?: TerminalCapabilities["multiplexer"];
      })
    | null
    | undefined,
  hasResolution: boolean,
): ImageRenderProtocol | null => {
  const override = caps?.image_protocol;
  if (override && override !== "auto") return "auto";
  // same rule OpenTUI applies before its kitty branch: a multiplexer mangles
  // kitty placements, so fall back to the glyph rather than reserve blank cells.
  if (caps?.multiplexer === "tmux") return null;
  if (caps?.kitty_graphics) return "kitty";
  if (caps?.sixel && hasResolution) return "sixel";
  return null;
};

// --- Floating-layer roots ---
// A slot inside one of these is a FLOAT child. Two decisions hang off it: the
// raster keeps its alpha only OUTSIDE floats in `transparent-partial` (an opaque
// island must never blend the desktop through), and its flatten bg is the
// float's own fill rather than the canvas (see style.slotBg's role arg). The
// toast shell is per-instance (`tfm-toast-<n>`) — every other root id is a
// singleton, so those are exact matches and the toast is a prefix.
// Literal ids, not imports: this is a leaf module, and pulling in the widget
// modules that own each float would close an import cycle.
export const FLOAT_ROOT_IDS: ReadonlySet<string> = new Set([
  "tfm-menu",
  "tfm-filemenu",
  "tfm-filemenu-sub",
  "tfm-prompt",
  "tfm-props",
  "tfm-conflict",
  "tfm-yesno",
  "tfm-pick",
  "tfm-bulkrename",
  "tfm-goto",
  "tfm-quicklook",
  "tfm-toolbar-palette",
]);
export const FLOAT_TOAST_PREFIX = "tfm-toast-";

/** is `id` (or a toast's `tfm-toast-<n>`) a floating-layer root? */
export const isFloatRootId = (id: unknown): boolean =>
  typeof id === "string" && (FLOAT_ROOT_IDS.has(id) || id.startsWith(FLOAT_TOAST_PREFIX));

export type SlotsCtx = {
  renderer(): CliRenderer;
  byId(id: string): MaybeNode;
  // live theme — always read through the getter, never captured
  colors(): Theme;
  uiStyle(): UiStyle;
  // [ui] icons — read live like uiStyle (mode flip re-rasters)
  iconsMode(): IconMode;
  // [ui] thumbnail-fit — read live for every drain and for the mounted-image
  // update path.
  thumbnailFit(): ThumbnailFitMode;
  // [ui] icon-style — read live (toggle re-rasters via resetIconQueue).
  iconStyle(): IconStyle;
  // injectable icon raster for tests (absent = the real iconPng)
  rasterIconPng?: typeof iconPng;
  // default thumb height in cells (the ICON_CELLS_H geometry let)
  iconCells(): number;
  // true while a modal menu/scrim owns the screen (drain re-applies scrim)
  modalOpen(): boolean;
  glyphFor(name: string): string;
  // tty mode (linux console): skip every raster/thumb spawn, glyphs only.
  // force-glyph does the same on modern terminals with buggy kitty graphics
  // (view/anims/transparency untouched).
  isTtyMode(): boolean;
  forceGlyph(): boolean;
  // transparent-bg force: chrome rasters keep alpha (they sit on the terminal
  // bg); float islands stay solid so their rasters keep flattening. Read live
  // like iconsMode (a flip re-rasters through the theme sig).
  transparentForce(): boolean;
  // full transparent-bg mode for icon rasters: `on` keeps alpha too, because
  // outline chrome has no rest fill to flatten onto.
  transparentBg(): TransparentBgMode;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

// dimHex lives in ./style (color vocabulary); re-exported here so existing
// importers of this module keep working unchanged
export { dimHex };

export const makeSlots = (ctx: SlotsCtx) => {
  // registry of every queued slot, drained or not: setScrim must reach
  // rasters that finished BEFORE the modal opened (the old queue pruned
  // done specs at the end of each drain — scrim then iterated an almost
  // empty queue and kitty rasters floated over the menu), and
  // resetIconQueue must re-queue drained slots for theme/resize re-rasters.
  // Pruned lazily in drainIconQueue when the slot node is gone from the tree.
  // This is the ONLY registry — a second `iconQueue` (the old design) grew
  // unbounded and re-armed dead specs on every reset.
  const allSpecs = new Map<string, IconSpec>();
  // specs not yet rastered across the whole registry. drainIconQueue uses it
  // to bail without even scheduling a pass: renderAll fires the drain from
  // several steps and syncWindow on every scroll write, and a pass with an
  // empty pending set only walked the tree looking for dead specs.
  let undrained = 0;
  let iconSeq = 0;
  let thumbJobs: ThumbJob[] = [];
  // per-slot ownership: pushThumbJob records the key of the job it queued for a
  // slot, so a drain that resolves the slot later can tell whether ITS job still
  // owns it. A rebuilt tile (new file, same `tfm-tile-N-thumb` id) re-pushes a
  // job and overwrites the key, which is how a stale in-flight raster is
  // rejected. This replaces the old "newer drain wins" generation bail, which
  // DROPPED the losing drain's jobs outright: a grid folder's thumbnails stayed
  // blank until the cwd changed, because renderGrid early-outs on an unchanged
  // listing and never re-pushed them.
  const thumbOwners = new Map<string, string>();
  // slot ids with a mounted thumbnail Image. Ownership keys are dropped on a
  // successful mount, so the live-policy walk needs its own registry; pruned
  // lazily in syncThumbnailFit when the slot is gone.
  const mountedThumbs = new Set<string>();
  // a drain in flight keeps its ownership keys: thumbJobs is emptied at drain
  // start, so the array length alone cannot tell the cap that work is running
  let thumbDraining = 0;
  // backstop for the one path that abandons a queued batch without draining it
  // (tty-mode flip between push and drain): entries are normally removed as
  // their job settles, so this only fires on a leak, and only while nothing is
  // queued (a big folder's in-flight batch must never lose its ownership keys —
  // that would reject the very rasters it is waiting for).
  const THUMB_OWNER_CAP = 4096;
  // icon drains are SERIALIZED instead of superseded: several renderAll steps
  // each fire drainIconQueue (sidebar, the iconQueue step, the grid), and a
  // supersession token stranded every spec a losing drain had already marked
  // done — its rasters were destroyed on the way out and the winner's pending
  // snapshot (taken at its own start) never revisited them, so the whole top
  // bar stuck on fallback glyphs until a resize/theme reset. One run at a time
  // with a rerun flag can't lose a spec.
  let iconDrain: Promise<void> | null = null;
  let iconDrainAgain = false;
  // resetIconQueue (theme flip / resize / icon-mode change) marks every spec
  // for a re-raster even if an in-flight pass already claimed it
  let iconForceRedrain = false;

  const currentThumbFit = (): ImageFit => thumbImageFit(ctx.thumbnailFit());

  const cellMetrics = () => {
    const r = ctx.renderer();
    const res = r.resolution;
    const cellW = res ? res.width / r.terminalWidth : 10;
    const cellH = res ? res.height / r.terminalHeight : 20;
    return { cellW, cellH, aspect: cellH > 0 ? cellH / cellW : 2 };
  };

  // Protocol for every raster tfm mounts (see imageProtocolFor). Read at drain
  // time: capabilities and the pixel resolution both land after boot. `null`
  // means "do not raster here" — the mount sites keep the glyph instead.
  const imageProtocol = (): ImageRenderProtocol | null =>
    // `!= null`: an absent resolution is the same "no pixels" as a null one —
    // sixel cannot place without pixel metrics either way.
    imageProtocolFor(ctx.renderer().capabilities, ctx.renderer().resolution != null);

  const makeIconSlot = (
    name: string,
    states: IconState[],
    heightCells = 1,
    initialState = 0,
    onMouseDown?: (ev: MouseEvent) => void,
    statesFactory?: () => IconState[],
    opts?: { faithful?: boolean },
  ): IconSlotHandle => {
    const slotId = `tfm-icon-${iconSeq++}`;
    const g = ctx.glyphFor(name);
    const spec: IconSpec = {
      slotId,
      name,
      heightCells,
      states,
      initialState,
      ...(statesFactory ? { statesFactory } : {}),
      ...(opts?.faithful ? { faithful: true } : {}),
    };
    allSpecs.set(slotId, spec);
    undrained++;
    return {
      el: Box(
        {
          id: slotId,
          width: Math.round(heightCells * 2),
          height: heightCells,
          // The raster art FILLS the slot (drawn at the slot's height), so
          // the fallback glyph must sit where that art sits: a top-aligned
          // glyph in a 2..5-row slot put the icon on the row ABOVE the name
          // (list view). The slot is a COLUMN box, so justifyContent centers
          // it vertically; horizontal placement is untouched.
          justifyContent: "center",
          ...(onMouseDown ? { onMouseDown } : {}),
        },
        Text({ id: `${slotId}-g`, content: g, fg: states[initialState]?.fg ?? states[0]?.fg }),
      ),
      slotId,
      spec,
    };
  };

  const setIconState = (spec: IconSpec | undefined, stateIdx: number): boolean => {
    if (!spec) return false;
    spec.initialState = stateIdx;
    const slot = ctx.byId(spec.slotId);
    if (!slot) return false;
    const kids = slot.getChildren();
    const stateImgs = kids.filter(
      (k) => typeof k.id === "string" && k.id.startsWith(`${spec.slotId}-s`) && k.id !== `${spec.slotId}-g`,
    );
    if (stateImgs.length === 0) {
      const glyphNode = kids.find((k) => k.id === `${spec.slotId}-g`);
      if (glyphNode) {
        try {
          glyphNode.fg = spec.states[stateIdx]?.fg;
        } catch {}
      }
      return false;
    }
    stateImgs.forEach((k, i) => {
      try {
        k.visible = i === stateIdx;
      } catch {}
    });
    return true;
  };

  // magick/renderer spawns are the bottleneck (~100ms each, SVGs worse); 3 workers
  // made big folders drip in one-by-one — match the icon raster cap's spirit
  // and keep the UI thread yielding between jobs
  const THUMB_WORKERS = 8;
  // icon rasters are the same class of job as thumbs (one spawned renderer each)
  // — bound them too, so a full re-raster cannot launch hundreds of concurrent
  // jobs all at once (the process gate in icons.ts caps spawns, not native churn)
  const ICON_WORKERS = 8;

  const drainThumbs = async () => {
    const jobs = thumbJobs;
    thumbJobs = [];
    // drop the backlog (a rebuild re-queues what it needs if tty mode flips off)
    if (ctx.isTtyMode() || ctx.forceGlyph()) return;
    // NO pixel-resolution gate. A terminal that never answers OpenTUI's
    // pixel-size query (stable iTerm2, some multiplexer frontends) leaves
    // `resolution` null FOREVER, and the old `!resolution` bail produced ZERO
    // rasters there — every tile stuck on its fallback glyph. cellMetrics'
    // 10x20 fallback below IS the pixel story on those terminals; the protocol
    // pick (imageProtocolFor) is what keeps us off a raster that could not
    // draw — that path keeps the glyph instead (see below).
    if (jobs.length === 0) return;
    thumbDraining++;
    try {
      // one protocol for the whole drain: it is a per-terminal decision, so a
      // `null` means NO job here can paint — keep every glyph.
      const protocol = imageProtocol();
      // priority first, then visible tiles, then the off-screen backlog —
      // Array#sort is stable, so each class keeps its push order
      jobs.sort((a, b) => thumbJobRank(a) - thumbJobRank(b));
      const { cellW, cellH } = cellMetrics();
      // Ownership entries are per JOB: drop ours once it settles (mounted,
      // rejected, or bailed) or the map grows for the life of the process. Only
      // OUR key is removed — a rebuild may have re-pushed the slot with a new one.
      const forgetThumb = (j: ThumbJob): void => {
        if (thumbOwners.get(j.slotId) === thumbJobKey(j)) thumbOwners.delete(j.slotId);
        mountedThumbs.delete(j.slotId);
      };
      let idx = 0;
      const worker = async () => {
        while (idx < jobs.length) {
          const j = jobs[idx++];
          if (!j) continue;
          // probe size/mtime for links and rows whose stats weren't filled at
          // build time (the synchronous statSync per tile used to block the
          // build phase). A 0-byte / oversize / unreadable file keeps its icon.
          if (j.probe) {
            // the queued ownership key used the build-time placeholders; a
            // successful probe changes mtimeMs/size, so re-key before the stale
            // check or the raster would reject its own job (dropped thumbnail)
            const queuedKey = thumbJobKey(j);
            const st = await probeThumbStat(j.probe);
            if (!st) {
              forgetThumb(j);
              continue;
            }
            j.mtimeMs = st.mtimeMs;
            j.size = st.size;
            if (thumbOwners.get(j.slotId) === queuedKey) thumbOwners.set(j.slotId, thumbJobKey(j));
          }
          let slot = ctx.byId(j.slotId);
          if (!slot) {
            forgetThumb(j);
            continue;
          }
          // "do not raster" sentinel: kitty is absent and sixel has no pixel
          // metrics (or no graphics at all). Mounting an ImageRenderable here
          // would reserve cells for a placement that lands blank, so keep the
          // crisp fallback glyph (same node the failure path below installs).
          if (protocol === null) {
            if (slot.getChildren().length === 0) {
              try {
                slot.add(Text({ content: j.fallbackGlyph, fg: ctx.colors().sidebarFgMuted }));
              } catch {}
            }
            forgetThumb(j);
            continue;
          }
          const hCells = j.hCells ?? ctx.iconCells();
          const jobBg = j.bg ?? ctx.colors().bg;
          // 2px inset so kitty's cell->pixel rounding never bleeds onto neighbors
          const pxW = Math.max(1, Math.round(j.wCells * cellW) - 2);
          const pxH = Math.max(1, Math.round(hCells * cellH) - 2);
          try {
            const bytes = await thumbPng(j.path, j.mtimeMs, j.size, pxW, pxH, jobBg, j.vector, j.video);
            const img = new ImageRenderable(ctx.renderer(), {
              id: `${j.slotId}-t`,
              source: bytes,
              width: j.wCells,
              height: hCells,
              // one global policy for every thumbnail source and surface
              fit: currentThumbFit(),
              protocol,
            });
            if (img.loadPromise) await img.loadPromise;
            // the policy can change while the source is decoding/loading. The
            // image is not mounted yet, so the live-update walk cannot see it;
            // settle on the CURRENT policy immediately before mounting.
            try {
              img.fit = currentThumbFit();
            } catch {}
            // RE-RESOLVE: a rebuild during the raster detached the captured node;
            // writing into it leaked a native image buffer and painted nowhere.
            // A same-id replacement is the live slot, so use the fresh lookup.
            slot = ctx.byId(j.slotId);
            // stale guard: if the slot was rebuilt for another file, its re-pushed
            // job overwrote our ownership key — drop this raster instead of
            // painting the wrong thumbnail (or, worse, the old file's)
            if (!slot || thumbOwners.get(j.slotId) !== thumbJobKey(j)) {
              try {
                img.destroy?.();
              } catch {}
              mountedThumbs.delete(j.slotId);
              continue;
            }
            // the raster is this slot's now — its ownership key has no further job
            thumbOwners.delete(j.slotId);
            // destroy, not detach: the replaced node (fallback glyph or a stale
            // raster) owns native memory that would otherwise wait for the GC poke
            destroyChildren(slot);
            slot.add(img);
            mountedThumbs.add(j.slotId);
          } catch {
            // `slot` is re-assigned inside the try above, so the catch sees the
            // unnarrowed type again — the optional chain re-establishes it
            if (slot?.getChildren().length === 0) {
              try {
                slot.add(Text({ content: j.fallbackGlyph, fg: ctx.colors().sidebarFgMuted }));
              } catch {}
            }
            forgetThumb(j);
          }
          await new Promise((r) => setTimeout(r, 0));
        }
      };
      await Promise.all(Array.from({ length: Math.min(THUMB_WORKERS, jobs.length) }, () => worker()));
    } finally {
      thumbDraining--;
    }
  };

  // Apply the live global policy to every mounted thumbnail. The source
  // pixels are policy-independent (all producers preserve the whole image),
  // so a mode change is a cheap draw-policy update rather than a re-raster.
  const syncThumbnailFit = (): void => {
    const fit = currentThumbFit();
    for (const slotId of mountedThumbs.keys()) {
      const img = ctx.byId(`${slotId}-t`);
      if (!img) {
        mountedThumbs.delete(slotId);
        continue;
      }
      try {
        (img as { fit?: ImageFit }).fit = fit;
      } catch {}
    }
  };

  const rasterStatesInto = async (
    slotId: string,
    name: string,
    states: IconState[],
    heightCells: number,
    wCells: number,
    initial: number,
    dimFactor = 1,
    idPrefix = "s",
    faithful = false,
    mountedSlot?: MaybeNode,
  ) => {
    const { cellW, cellH } = cellMetrics();
    const protocol = imageProtocol();
    // "do not raster" sentinel (see imageProtocolFor): no protocol here can
    // actually paint, so build NO ImageRenderable — the slot keeps its glyph
    // node visible (runIconDrain hides it only when imgs come back non-empty).
    if (protocol === null) return [];
    // `transparent` = raster keeps alpha; strip it inside floating layers in
    // partial mode so an opaque island can't blend the desktop through.
    // transparent-bg force keeps alpha outside floats too (chrome tiles are
    // transparent under force); float children keep flattening onto the island.
    const transparent = iconTransparent(
      ctx.iconsMode(),
      isFloatChild(mountedSlot ?? ctx.byId(slotId)),
      ctx.transparentBg(),
    );
    const imgs: ImageRenderable[] = [];
    for (let si = 0; si < states.length; si++) {
      const st = states[si];
      if (st === undefined) continue;
      try {
        const pxW = Math.max(1, Math.round(wCells * cellW));
        const pxH = Math.max(1, Math.round(heightCells * cellH));
        // faithful slots keep the asset palette (brand art); everything else
        // tints to the slot fg. bg still flattens in opaque mode either way.
        const bytes = faithful
          ? await brandPng(name, pxW, pxH, transparent ? undefined : dimHex(st.bg, dimFactor))
          : await (ctx.rasterIconPng ?? iconPng)(
              name,
              dimHex(st.fg, dimFactor),
              dimHex(st.bg, dimFactor),
              pxW,
              pxH,
              // bg arrives ignored in transparent mode (the key drops it, so all
              // states share one raster) — kept in the signature for call-site compat
              { transparent, style: ctx.iconStyle() },
            );
        const img = new ImageRenderable(ctx.renderer(), {
          id: `${slotId}-${idPrefix}${si}`,
          source: bytes,
          width: wCells,
          height: heightCells,
          fit: "fit",
          protocol,
        });
        if (img.loadPromise) await img.loadPromise;
        img.visible = si === initial;
        imgs.push(img);
      } catch (err) {
        // a raster that never lands leaves the small fallback glyph in place
        // forever (the documented wrong-slot-name failure mode) — this line is
        // where the actual cause shows up
        swallow(`icon slot raster ${name}`, err);
      }
    }
    return imgs;
  };

  // ONE pass over the specs pending at its start (or every spec after a reset).
  // Never runs concurrently with itself — drainIconQueue serializes it — and the
  // protocol is settled BEFORE a spec is marked done: a `null` protocol (no
  // placement here can paint) leaves the spec undone so a later drain retries it,
  // while a spec that IS marked done either got its rasters or genuinely failed.
  const runIconDrain = async (): Promise<void> => {
    const specs = [...allSpecs.values()];
    const pending = iconForceRedrain ? specs : specs.filter((s) => !s.done);
    iconForceRedrain = false;
    // Orphan sweep is only meaningful when the registry holds more specs than
    // this pass looked at (a rebuild left the previous build's specs behind).
    // A first build or a whole-registry re-raster has nothing to sweep: the
    // worker loop below drops any spec whose node is already gone.
    const sweepOrphans = allSpecs.size > pending.length;
    const aspect = cellMetrics().aspect;
    // bounded pool (like drainThumbs): a resize/theme flip re-rasters EVERY
    // registered slot, and an unbounded Promise.all launched one job per slot
    let idx = 0;
    const worker = async (): Promise<void> => {
      while (idx < pending.length) {
        const spec = pending[idx++];
        if (!spec) continue;
        // settle the protocol BEFORE claiming the spec: with `null` no placement
        // here can paint (see imageProtocolFor), so leave it undone for a later
        // drain to retry instead of marking it done with no rasters attached.
        if (imageProtocol() === null) continue;
        if (!spec.done) {
          spec.done = true;
          undrained--;
        }
        const slot = ctx.byId(spec.slotId);
        if (!slot) {
          // dead on the spot (rebuilt out from under the queue): drop it now
          // instead of paying a second byId in the liveness sweep
          allSpecs.delete(spec.slotId);
          continue;
        }
        if (spec.statesFactory) {
          try {
            spec.states = spec.statesFactory();
          } catch {}
        }
        // faithful brand art is rarely cell-proportioned (the tfm logo is
        // landscape in tall cells): stretch the slot to the asset's own
        // aspect so the raster fills its box instead of letterboxing.
        // Unparseable dims fall back to the square cell-aspect assumption.
        const artAspect = spec.faithful ? await svgAspect(spec.name).catch(() => null) : null;
        const wCells = Math.max(1, Math.round(spec.heightCells * aspect * (artAspect ?? 1)));
        const imgs = await rasterStatesInto(
          spec.slotId,
          spec.name,
          spec.states,
          spec.heightCells,
          wCells,
          spec.initialState,
          1,
          "s",
          spec.faithful ?? false,
          slot,
        );
        if (imgs.length === 0) {
          // no rasters landed: re-apply the live state so the fallback glyph
          // fg reflects spec.initialState as of NOW (a hover/toggle or a
          // statesFactory refresh during the raster may have moved it)
          setIconState(spec, spec.initialState);
          continue;
        }
        slot.width = wCells;
        const kids = slot.getChildren();
        // drop previous rasters (e.g. after a resize re-raster at new cell
        // pixels) — DESTROY them, or each re-raster leaks their native buffers
        kids
          .filter((k) => typeof k.id === "string" && k.id.startsWith(`${spec.slotId}-s`))
          .forEach((k) => {
            try {
              slot.remove(k);
            } catch {}
            try {
              k.destroy();
            } catch {}
          });
        const glyphNode = kids.find((k) => typeof k.id === "string" && k.id.endsWith("-g"));
        // glyph stays in the slot (hidden) so the scrim can fall back to it
        if (glyphNode) {
          try {
            glyphNode.visible = false;
          } catch {}
        }
        imgs.forEach((im) => {
          slot.add(im);
        });
        // a hover/toggle that landed during the raster flipped
        // spec.initialState, but the new images carry visibility from the
        // state captured at drain start — re-apply the live state now that
        // they are mounted
        setIconState(spec, spec.initialState);
      }
    };
    await Promise.all(Array.from({ length: Math.min(ICON_WORKERS, pending.length) }, () => worker()));
    // drop specs whose slot node is gone from the tree (tiles/sidebars
    // rebuilt by renderAll): their spec objects are dead weight and the
    // tile refs that kept them alive are gone too. Everything still
    // mounted stays in the registry — the scrim and retheme re-rasters
    // need it (see allSpecs above).
    //
    // Prune on node-liveness REGARDLESS of `done`: on terminals where the
    // protocol never resolves (tmux, sixel without pixel metrics) the
    // `imageProtocol() === null` bail above leaves every spec `done = false`
    // forever, so the old `spec.done &&` guard kept every destroyed slot's
    // spec in the registry for the life of the process.
    if (sweepOrphans) {
      for (const [id, spec] of allSpecs) {
        if (ctx.byId(id)) continue;
        if (!spec.done) undrained--;
        allSpecs.delete(id);
      }
    }
    // re-rasters made fresh images visible; while a modal scrim is up the icons
    // must fall back to dimmed glyphs or they float over the menu
    if (ctx.modalOpen()) setScrim(true);
  };

  // Serialized entry point: concurrent calls coalesce into the running pass
  // plus at most one rerun, so a spec is never left done-but-unrastered (the
  // old per-drain supersession token stranded exactly those).
  const drainIconQueue = (): Promise<void> => {
    if (ctx.isTtyMode() || ctx.forceGlyph()) return Promise.resolve();
    // NO pixel-resolution gate (see drainThumbs): a null `resolution` means the
    // terminal never answered the pixel query, not that there are no pixels to
    // raster into — cellMetrics falls back to 10x20 for exactly this case.
    // Bail when NO placement here can paint (tmux, sixel without pixel
    // metrics): the slots already carry their glyph nodes from makeIconSlot,
    // so there is nothing to do here. Gating on the protocol ONCE here (instead
    // of per-spec inside runIconDrain) stops every renderAll step from
    // re-walking the whole registry on these terminals.
    if (imageProtocol() === null) return Promise.resolve();
    // Nothing queued: renderAll fires this from several steps and syncWindow
    // on every scroll write, and a pass with an empty pending set only walked
    // the tree looking for dead specs. A rebuild registers new slots
    // (undrained > 0) — that is the one time a pass has work, and the one time
    // the orphan sweep is due.
    if (undrained === 0 && !iconForceRedrain) return Promise.resolve();
    iconDrainAgain = true;
    if (!iconDrain) {
      iconDrain = (async () => {
        try {
          while (iconDrainAgain) {
            iconDrainAgain = false;
            await runIconDrain();
          }
        } finally {
          iconDrain = null;
        }
      })();
    }
    return iconDrain;
  };
  // narrowed view of the byId seam (see ../lib/node-like): only the members
  // the scrim touches. `fg` is a ColorInput because the seam hands back the
  // real renderable, whose fg IS a parsed RGBA once assigned a theme hex.
  type SlotNode = {
    id?: unknown;
    parent?: SlotNode | null;
    visible?: boolean;
    fg?: ColorInput;
    getChildren?: () => Iterable<SlotNode>;
  };

  // walk up to the nearest floating-layer root (see isFloatRootId)
  const isFloatChild = (slot: SlotNode | null | undefined): boolean => {
    let cur: SlotNode | null | undefined = slot?.parent;
    while (cur) {
      if (isFloatRootId(cur.id)) return true;
      cur = cur.parent;
    }
    return false;
  };

  const setScrim = (on: boolean) => {
    for (const spec of allSpecs.values()) {
      const slot: SlotNode | null | undefined = ctx.byId(spec.slotId);
      if (!slot) continue;
      if (on && isFloatChild(slot)) continue;
      const kids = [...(slot.getChildren?.() ?? [])];
      const glyphNode = kids.find((k) => k.id === `${spec.slotId}-g`);
      if (!glyphNode) continue;
      const stateImgs = kids.filter((k) => typeof k.id === "string" && k.id.startsWith(`${spec.slotId}-s`));
      if (stateImgs.length === 0 && !spec.done) continue;
      if (on) {
        stateImgs.forEach((k) => {
          try {
            k.visible = false;
          } catch {}
        });
        try {
          glyphNode.fg = dimHex(spec.states[spec.initialState]?.fg ?? ctx.colors().sidebarFg, 0.41);
          glyphNode.visible = true;
        } catch {}
      } else {
        if (stateImgs.length === 0) {
          try {
            glyphNode.visible = true;
          } catch {}
        } else {
          try {
            glyphNode.visible = false;
          } catch {}
          stateImgs.forEach((k, i) => {
            try {
              k.visible = i === spec.initialState;
            } catch {}
          });
        }
      }
    }
  };

  // clickable "esc"/close hint shared by floating UIs (prompt/props/menu) —
  // an icon-slot widget, so it lives with the slot machinery. It is a FLOAT
  // child by default: its rest raster flattens onto the floating layer's fill
  // (style.slotBg role "float"), never onto the canvas, which would punch a
  // canvas-colored square into the panel. `chrome` opts out for the one caller
  // that is NOT a float (the terminal pane header). Under transparent-bg force
  // the wrapper clears its rest fill too: the raster covers 2 of the 3 cells,
  // so without this the padding cell paints one opaque square in a bare bar
  // (safe for float callers — the island fill shows through).
  const escHintBtn = (id: string, onClose: () => void, opts?: { chrome?: boolean }): SlotElement => {
    const tForce = ctx.transparentForce() ? ("force" as const) : undefined;
    const states = (): IconState[] => [
      {
        fg: ctx.colors().sidebarFgMuted,
        bg: slotBg(ctx.uiStyle(), ctx.colors(), ctx.colors().sidebarBg, opts?.chrome ? "chrome" : "float"),
      },
      { fg: ctx.colors().white, bg: ctx.colors().hoverBg },
    ];
    const slot = makeIconSlot("close", states(), 1, IconStateIdx.Rest, undefined, states);
    const paint = (on: boolean) => {
      setIconState(slot.spec, toggleIconState(on, false));
      try {
        const n = ctx.byId(id);
        if (n) applySurface(n, btnSurface(ctx.uiStyle(), ctx.colors(), on, ctx.colors().sidebarBg, tForce));
      } catch {}
    };
    return iconButton({
      id,
      slot: slot.el,
      width: 3,
      surface: btnSurface(ctx.uiStyle(), ctx.colors(), false, ctx.colors().sidebarBg, tForce),
      paint,
      setPointer: ctx.setPointer,
      onMouseDown: () => onClose(),
    });
  };

  return {
    cellMetrics,
    escHintBtn,
    makeIconSlot,
    setIconState,
    drainThumbs,
    syncThumbnailFit,
    drainIconQueue,
    setScrim,
    nextIconId: (): string => `tfm-icon-${iconSeq++}`,
    resetIconQueue: (): void => {
      // boot-baked slots may have already drained and left the pending set —
      // the registry keeps them reachable for theme/resize re-rasters (the
      // old second queue grew unbounded; allSpecs prunes by node-liveness).
      // iconForceRedrain also covers a pass that is mid-flight right now: the
      // rerun revisits EVERY spec even one the in-flight pass already claimed.
      for (const s of allSpecs.values()) s.done = false;
      undrained = allSpecs.size;
      iconForceRedrain = true;
      // an icon-style toggle also flips the fallback glyphs (shown pre-raster
      // and under the scrim): repaint mounted ones now so a failed/slow
      // raster can't strand the old style's glyph
      for (const s of allSpecs.values()) {
        try {
          const slot = ctx.byId(s.slotId);
          const kids = slot?.getChildren?.() ?? [];
          const g = kids.find((k) => typeof k.id === "string" && k.id.endsWith("-g"));
          if (g) (g as { content?: unknown }).content = ctx.glyphFor(s.name);
        } catch {}
      }
      if (iconDrain) iconDrainAgain = true;
    },
    pushThumbJob: (job: ThumbJob): void => {
      if (ctx.isTtyMode() || ctx.forceGlyph()) return;
      thumbOwners.set(job.slotId, thumbJobKey(job));
      // Leak backstop, only while nothing is queued: a queued batch's ownership
      // keys are what its rasters validate against, so evicting one would reject
      // a thumbnail it is still waiting for. Settled jobs remove their own entry.
      if (thumbOwners.size > THUMB_OWNER_CAP && thumbJobs.length === 0 && thumbDraining === 0) {
        for (const k of thumbOwners.keys()) {
          if (thumbOwners.size <= THUMB_OWNER_CAP) break;
          thumbOwners.delete(k);
        }
      }
      thumbJobs.push(job);
    },
  };
};
