import {
  Box,
  type CliRenderer,
  CodeRenderable,
  detectLinks,
  LineNumberRenderable,
  MarkdownRenderable,
  ScrollBoxRenderable,
  Text,
  TextTableRenderable,
  type SyntaxStyle,
} from "@opentui/core";
import type { Stats } from "node:fs";
import { opendir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { destroyChildren, debounced, type Scheduler } from "../lib/uiutil";
import { dividerRow, slotBg, type UiStyle } from "./style";
import { extOf, fileIconFor, fileIsAudio, fileIsGif, fileIsImage, fileIsVideo, gifFrameCount } from "../fs/filetype";
import { isPrivilegeError } from "../fs/elevate";
import { errCode } from "../fs/fsutil";
import { batThemeFor } from "../fs/bat";
import { ansiToStyledText } from "./bat-ansi";
import { detectArchiveFormat } from "../fs/archive";
import { type ArchiveListEntry, readArchiveEntries } from "../fs/archive-read";
import { fmtBytes } from "../fs/propsinfo";
import { canThumbVideo } from "./icons";
import type { ThumbJob } from "./ui-slots";
import { buildSyntaxStyle, isTextLike, PREVIEW_FT_BY_EXT, syntaxStyleSig } from "./syntax";
import type { Theme } from "../config/config";
import type { WrapMode } from "../config/config-schema";
import { scrollbarTrackColors } from "./ui-boot-layout";
import type { MaybeNode } from "../lib/node-like";
import type { QuicklookGeometry, QuicklookSession } from "./ui-quicklook";

// --- Preview pane (right sidebar): image thumbs go through the shared
// thumb-job sink, text files render via CodeRenderable + tree-sitter
// (machinery in ./syntax.ts), directories get a header + entry count (full
// stats live in Properties…), audio files an info card, archives a read-only
// entry listing. ctx-seamed like ui-props/ui-term; the gen-counter guards
// stale async file reads so a slow preview can't paint over a newer one.
// tfm-preview-* ids stay byte-identical.
//
// The same content renders into the quicklook float (./ui-quicklook) through
// ONE implementation: renderInto() below takes its target node and geometry,
// the PaneSurface/float surface each keep their own gen counter and cached code
// node (a node can only be mounted once). The pane path is unchanged. ---

type PreviewCtx = {
  renderer: CliRenderer;
  byId(id: string): MaybeNode;
  colors(): Theme;
  uiStyle(): UiStyle;
  previewEnabled(): boolean; // config.ui.previewEnabled
  previewWidth(): number; // config.ui.previewWidth
  // Is the preview ACTUALLY on screen? With auto-hide on it is collapsed most
  // of the time, yet every selection move would still rebuild the pane (and
  // allocate its native Text/Code buffers) — pure wasted churn that OOMs this
  // app. Skip the rebuild entirely while hidden/collapsed. Wiring always
  // supplies it.
  // The quicklook float ignores these gates on purpose: it exists to preview
  // while the pane is hidden.
  visible(): boolean;
  // coalesce rapid selection-driven rebuilds (arrow keys, rubber band) instead
  // of clearing + re-allocating the pane per step; injectable for tests
  sched: Scheduler;
  termH(): number; // renderer.terminalHeight — LIVE read
  focusKey(): string | null; // focused tile's key, else null
  tileRefs: Map<string, { selected: boolean }>; // tileRefsByKey — shared by ref; only .forEach read here
  pushThumbJob(job: ThumbJob): void; // thumbJobs is SWAPPED (reassigned) by drainThumbs — never capture the array
  // the one quicklook session this instance registers its float renderer on
  // (built once in index.ts, shared with the keymap quicklook widget)
  quicklookSession: QuicklookSession;
  drainThumbs(): void;
  drainIconQueue(): void;
  nextIconId(): string; // `tfm-icon-${iconSeq++}`
  fallbackGlyphFor(name: string): string; // glyph[name] ?? glyph.file!
  // tty mode (linux console): skip the image raster branch, no graphics
  // protocol, so the slot would sit empty. force-glyph does the same for
  // buggy kitty impls. Wiring always supplies both.
  isTtyMode(): boolean;
  forceGlyph(): boolean;
  // global wrap mode ([ui] wrap-mode): code bodies and markdown fences
  // render in this mode; prose (.txt bodies, markdown paragraphs) always
  // word-wraps.
  wrapMode(): WrapMode;
  // plugin preview text (first matching ext wins in load order). Null/empty =
  // fall through to core. Throwing never breaks the pane. Stale guarded by
  // the same gen-counter as core file reads.
  pluginPreview: (path: string) => Promise<string | null>;
  // root preview: non-interactive `sudo -n cat` only (cached timestamp) — a
  // preview must never pop a password prompt on every focus move. Null =
  // keep the blank pane, same as an unreadable file today. Files only:
  // unreadable directories still show "can't list this folder".
  sudoCat: (path: string) => Promise<string | null>;
  // bat highlight (system bat/batcat via ../fs/bat, wired in grid.ts):
  // ANSI-styled output at the given body width/wrap, or null to fall back
  // to the tree-sitter CodeRenderable below. Optional — absent means no
  // bat, byte-identical to the old pane.
  batPreview?: (path: string, width: number, wrap: WrapMode, batTheme?: string | null) => Promise<string | null>;
  // [ui] bat-preview, live-read per render. Absent = on (old behavior).
  // Read BEFORE the cache check so toggling off evicts the bat node for
  // the focused file on the next render instead of serving it stale.
  batEnabled?: () => boolean;
  // live app theme PRESET name (null = no preset / custom theme). Preview
  // maps it once per render via batThemeFor: the mapped bat theme (null =
  // unmapped, bat keeps its own theme) is both the cache discriminator
  // and the value forwarded to batPreview. A preset->unmapped flip that
  // leaves the tree-sitter signature untouched must still rebuild the
  // bat node with the new --theme decision instead of serving it stale.
  batPreset?: () => string | null;
};

// which container the shared render paints into: one gen counter and one
// cached code node each, so a float refresh can never cancel a pane read.
type PreviewSurface = "pane" | "float";
type SurfaceState = {
  gen: number;
  code: {
    key: string;
    mtimeMs: number;
    size: number;
    // the wrap mode the node was built with — a toggle must not be served
    // the stale wrap from the cache (key/mtime/size don't change on toggle)
    wrap: string;
    width: number;
    height: number;
    // the bat decision the node was built under. A node built after bat
    // was tried and fell through records bat: true (wanted) so a broken
    // bat is not respawned on every render; flipping the toggle mismatches
    // here and forces exactly one rebuild.
    bat: boolean;
    // MAPPED bat theme the node was built with (null = unmapped/default;
    // two unmapped presets share null and must not bust each other)
    theme: string | null;
    // whichever renderable the last preview mounted — every body (code and
    // markdown) rides in a scrollbox, so the cached node is the scroller and
    // scroll position survives re-previews of one file.
    node: ScrollBoxRenderable;
  } | null;
};

// A GIF's frame table is read for the "(animated GIF, N frames)" label only
// while the file is small enough that buffering it is cheap. Past this the
// label is dropped entirely (the first frame still renders) — the old
// 32 MiB cap loaded the whole file synchronously on every GIF preview render
// for a one-line label.
const GIF_COUNT_READ_MAX = 1024 * 1024;
// A preview directory shows only an entry count. Walking a 100k-entry folder
// just to finish the count would stall the pane, so stop at this many and say
// "N+ items".
const DIR_COUNT_CAP = 10_000;

// non-blocking entry count: opendir streams the names, so the frame loop keeps
// running even on a huge/network folder (readdirSync froze it per focus move)
const countDirEntries = async (dir: string): Promise<number> => {
  const handle = await opendir(dir);
  let n = 0;
  try {
    for await (const _ of handle) {
      if (++n >= DIR_COUNT_CAP) break;
    }
  } finally {
    await handle.close().catch(() => {});
  }
  return n;
};

// one archive listing row: the name clipped so the size column stays
// right-aligned (the tail is kept — the file name lives there)
const archiveRow = (e: ArchiveListEntry, w: number): string => {
  const size = fmtBytes(e.size);
  const nameW = Math.max(1, w - 4 - size.length);
  const name = e.name.length > nameW ? `…${e.name.slice(-(nameW - 1))}` : e.name;
  return ` ${name}${" ".repeat(Math.max(1, w - 2 - name.length - size.length))}${size}`;
};

export const makePreview = (ctx: PreviewCtx) => {
  const TEXT_PREVIEW_MAX = 262144;

  const surfaces: Record<PreviewSurface, SurfaceState> = {
    pane: { gen: 0, code: null },
    float: { gen: 0, code: null },
  };

  // --- syntax highlighting for the preview pane: tree-sitter machinery (extra
  // parser registration, filetype map, style builder) lives in ./syntax.ts ---
  let previewSyntaxStyle: InstanceType<typeof SyntaxStyle> | null = null;
  let previewSyntaxSig = "";
  const getPreviewSyntaxStyle = () => {
    const colors = ctx.colors();
    const sig = syntaxStyleSig(colors as Theme);
    if (!previewSyntaxStyle || previewSyntaxSig !== sig) {
      // Destroy the evicted node BEFORE the style: pane removal only detaches,
      // so an orphaned node with an in-flight highlight would otherwise call
      // getStyle() on the destroyed style (OpenTUI's catch degrades it to a
      // warn + plain repaint) and hold its native buffers until finalizers.
      // destroy() makes its continuations bail on isDestroyed.
      destroyCachedNode("pane");
      destroyCachedNode("float");
      try {
        previewSyntaxStyle?.destroy();
      } catch {}
      previewSyntaxStyle = buildSyntaxStyle(colors as Theme);
      previewSyntaxSig = sig;
    }
    return previewSyntaxStyle;
  };
  let previewCodeSeq = 0;
  // NOTE: the global mode reaches markdown FENCES only. Fence blocks
  // carry their info-string filetype (e.g. javascript) while prose blocks
  // stay filetype markdown, so the two are separable without token
  // internals. Prose always word-wraps (char-sliced prose is unreadable,
  // clipped prose breaks mid-word — both reported); tables keep word too
  // (measured cells). Content is set once at construction here and never
  // updated, so walk-once covers every node (no reconciliation can
  // introduce unwalked ones later).
  const restyleMarkdownWrap = (root: MaybeNode, mode: WrapMode): void => {
    const kids: unknown[] = (root as { getChildren?: () => unknown[] }).getChildren?.() ?? [];
    for (const k of kids) {
      try {
        if (k instanceof TextTableRenderable) continue;
        if (k instanceof CodeRenderable && (k as CodeRenderable).filetype !== "markdown") {
          (k as CodeRenderable).wrapMode = mode;
        }
        restyleMarkdownWrap(k as MaybeNode, mode);
      } catch {}
    }
  };
  // bodies ride in a scrollbox (fixed bodyH viewport over full-height
  // content): long files scroll under the cursor instead of clipping, and
  // the line-number gutter — which measures to the full logical line
  // count — scrolls in sync instead of running past short content. The bar
  // wears the theme via the shared boot-layout mapping; a theme flip
  // rebuilds the node anyway (style sig evicts the cache), so no retheme
  // hook is needed. Scrollers are built inline per branch: widths/colors
  // are render locals, not factory state.
  const destroyCachedNode = (surface: PreviewSurface) => {
    // destroy() only DETACHES children — a gutter/markdown wrapper would
    // leak its inner nodes' native buffers (and an in-flight highlight
    // would keep touching the destroyed style). destroyRecursively is
    // identical for bare Text/Code nodes (they have no children), so one
    // helper covers all.
    try {
      surfaces[surface].code?.node.destroyRecursively();
    } catch {}
    surfaces[surface].code = null;
  };

  // focused tile, else single selected, else the multi-selection summary —
  // both surfaces target the same file
  const resolveTarget = (): { kind: "key"; key: string } | { kind: "multi"; n: number } | { kind: "none" } => {
    const fk = ctx.focusKey();
    if (fk) return { kind: "key", key: fk };
    let selCount = 0;
    let selKey: string | null = null;
    ctx.tileRefs.forEach((r, k) => {
      if (r.selected) {
        selCount++;
        selKey = k;
      }
    });
    if (selCount === 1 && selKey) return { kind: "key", key: selKey };
    if (selCount > 1) return { kind: "multi", n: selCount };
    return { kind: "none" };
  };

  // The shared render: `target` is the pane box or the quicklook body, `geo`
  // its geometry in the pane's units (divider width = w - 2, text bodies
  // w - 2, body height h - 6, media fit h - 8).
  const renderInto = async (target: MaybeNode, surface: PreviewSurface, geo: QuicklookGeometry): Promise<void> => {
    if (!target) return;
    const s = surfaces[surface];
    const gen = ++s.gen;
    const colors = ctx.colors();
    // destroy the previous content's nodes (each owns a native TextBuffer) —
    // but keep the cached code node, which the cache-hit path below re-adds;
    // destroying that here would be a use-after-destroy
    destroyChildren(target, s.code?.node);

    const src = resolveTarget();
    if (src.kind === "multi") {
      target.add(Text({ content: `${src.n} items selected`, fg: colors.white }));
      return;
    }
    if (src.kind === "none") {
      target.add(Box({ height: 1 }));
      target.add(Text({ content: "no selection", fg: colors.sidebarFgMuted }));
      return;
    }
    const key = src.key;

    // async stat: a hung/network path must not block the render loop, and one
    // stat answers both the exists and the isDir/size/mtime questions (the old
    // existsSync + statSync pair paid two sync syscalls per focus move)
    let st: Stats;
    try {
      // follow ON PURPOSE: the gates below read target CONTENT (thumb raster,
      // text body, cache key) and no size number ships from this st — the
      // on-disk invariant covers displayed sizes, not content decisions
      st = await stat(key);
    } catch (err) {
      if (gen !== s.gen) return;
      // a key that isn't on disk at all (vanished file, or an archive member's
      // URI this pane can't preview) keeps the old "no selection" text; any
      // other stat failure (permissions) is a real "source gone"
      const code = errCode(err);
      const missing = code === "ENOENT" || code === "ENOTDIR";
      target.add(Text({ content: missing ? "no selection" : "source gone", fg: colors.sidebarFgMuted }));
      return;
    }
    if (gen !== s.gen) return;
    const isDirTarget = st.isDirectory();

    target.add(Text({ content: ` ${path.basename(key)}${isDirTarget ? "/" : ""}`, fg: colors.white }));
    target.add(Text({ content: dividerRow("~", geo.w), fg: colors.divider }));

    // directories show a count + pointer instead of a blank pane under a
    // header (full stats live in right-click → Properties…)
    if (isDirTarget) {
      try {
        const n = await countDirEntries(key);
        if (gen !== s.gen) return;
        target.add(
          Text({
            content: ` ${n}${n >= DIR_COUNT_CAP ? "+" : ""} item${n === 1 ? "" : "s"} — Properties… for details`,
            fg: colors.sidebarFgMuted,
          }),
        );
      } catch {
        if (gen !== s.gen) return;
        target.add(Text({ content: "can't list this folder", fg: colors.sidebarFgMuted }));
      }
      void ctx.drainIconQueue();
      return;
    }

    // plugin previews win over core (csv viewers, log colorizers…) — first
    // matching ext in load order. Empty/throwing falls through to core.
    // Files only, mirroring the text gate below: a FIFO/device/socket with a
    // plugin extension must never reach the synchronous plugin read.
    if (st.isFile()) {
      try {
        const text = await ctx.pluginPreview(key);
        if (gen !== s.gen) return;
        if (typeof text === "string" && text.length) {
          const maxLines = Math.max(4, geo.h - 8);
          for (const line of text.split("\n").slice(0, maxLines)) {
            target.add(Text({ content: ` ${line}`.slice(0, Math.max(0, geo.w - 1)), fg: colors.white }));
          }
          return;
        }
      } catch {}
      if (gen !== s.gen) return;
    }

    // archives: a READ-ONLY listing (name + size rows) — nothing is extracted
    // and nothing is entered (browsing inside an archive is its own feature).
    // A format we cannot read in-process (7z/rar/…) falls through to the
    // generic file card below.
    const archiveFmt = detectArchiveFormat(key);
    if (archiveFmt) {
      const entries = await readArchiveEntries(key, archiveFmt);
      if (gen !== s.gen) return;
      if (entries) {
        const maxRows = Math.max(1, geo.h - 4);
        const shown = entries.length > maxRows ? maxRows - 1 : entries.length;
        for (const e of entries.slice(0, shown)) {
          target.add(Text({ content: archiveRow(e, geo.w), fg: colors.white }));
        }
        if (shown < entries.length) {
          target.add(Text({ content: ` … ${entries.length - shown} more`, fg: colors.sidebarFgMuted }));
        }
        return;
      }
    }

    // audio: a static info card (type + size). Duration/bitrate would need an
    // ffprobe run per selection move — the bundled binary in ./fs/videobin is
    // ffmpeg for video frames only, and a spawn per focus move is exactly the
    // blocking this pane must never do, so the card stays static.
    if (fileIsAudio(key)) {
      const ext = extOf(key).toUpperCase();
      target.add(Text({ content: ` ${ext || "Audio"} audio`, fg: colors.white }));
      target.add(Text({ content: ` ${fmtBytes(st.size ?? 0)}`, fg: colors.sidebarFgMuted }));
      return;
    }

    // pictures and videos (ffmpeg present): render the actual content instead
    // of nothing (skipped in tty / force-glyph mode, no working graphics)
    const isVideo = fileIsVideo(key);
    if (
      !ctx.isTtyMode() &&
      !ctx.forceGlyph() &&
      (fileIsImage(key) || (isVideo && canThumbVideo())) &&
      st.size > 0 &&
      st.size <= 26214400
    ) {
      const w = Math.max(4, geo.w - 2);
      const h = Math.max(3, geo.h - 2);
      const slotId = ctx.nextIconId();
      target.add(
        Box(
          { width: "100%", flexDirection: "row", justifyContent: "center" },
          Box({ id: slotId, width: w, height: h }),
        ),
      );
      ctx.pushThumbJob({
        slotId,
        path: key,
        mtimeMs: st.mtimeMs ?? 0,
        size: st.size,
        wCells: w,
        hCells: h,
        // a float island is always filled, so its raster flattens onto the
        // panel fill instead of the canvas (style.slotBg's role)
        bg:
          surface === "pane"
            ? slotBg(ctx.uiStyle(), colors, colors.sidebarBg)
            : slotBg(ctx.uiStyle(), colors, colors.sidebarBg, "float"),
        vector: key.toLowerCase().endsWith(".svg"),
        video: isVideo,
        fallbackGlyph: ctx.fallbackGlyphFor(fileIconFor(key)),
        priority: true, // must not wait behind the grid's thumbnail backlog
      });
      void ctx.drainThumbs();
      // shortcut: a GIF shows its FIRST frame only (a slot mounts one raster,
      // there is no frame sequencing in this pipeline), upgrade to real
      // animation when a slot can carry kitty frame control data.
      if (fileIsGif(key) && st.size <= GIF_COUNT_READ_MAX) {
        let frames = 0;
        try {
          // header-only walk: gifFrameCount bails on the first malformed byte,
          // so a corrupt tail never costs more than the walk itself
          frames = gifFrameCount(new Uint8Array(await readFile(key)));
        } catch {}
        if (gen !== s.gen) return;
        if (frames > 1) {
          target.add(Text({ content: ` (animated GIF, ${frames} frames)`, fg: colors.sidebarFgMuted }));
        }
      }
      return;
    }

    if (!isTextLike(key) || !st.isFile() || st.size > TEXT_PREVIEW_MAX) return;

    // Lazy plain-text read: only the first 64 KiB is rendered, read exactly
    // that much instead of buffering the whole file just to slice it.
    // Cache hits and the bat branch (below) never pay it. A privilege error
    // gets one quiet non-interactive sudo-cat attempt (never prompts —
    // focus moves constantly, a password popup per move is unusable);
    // null keeps the blank pane, same as an unreadable file today.
    const readText = async (): Promise<string | null> => {
      try {
        return await Bun.file(key).slice(0, 65536).text();
      } catch (err) {
        if (!isPrivilegeError(err)) return null;
        const elevated = await ctx.sudoCat(key).catch(() => null);
        if (gen !== s.gen) return null;
        return elevated ? elevated.slice(0, 65536) : null;
      }
    };
    try {
      if (gen !== s.gen) return;
      // Called BEFORE the cache check on purpose: it nulls the cached nodes
      // when the theme sig changed, so a stale styled node can't survive a
      // re-preview of the same unchanged file (the cache-hit return below
      // would otherwise keep painting the OLD theme until some OTHER file
      // was previewed).
      const syntaxStyle = getPreviewSyntaxStyle();
      if (!syntaxStyle) return;
      const mtimeMs = st.mtimeMs ?? 0;
      const size = st.size ?? 0;
      // global wrap mode: code bodies and markdown blocks render in it.
      // "none" clips instead of wrapping (word mode still hard-slices
      // spaceless code runs by character, so it can never mean "no wrap"
      // for code). Markdown prose/tables keep word wrap — typography, not
      // code. Files without a tree-sitter filetype render as unstyled code
      // and follow the mode too (they used to force word wrap as "prose",
      // which char-sliced long key=value config lines).
      const wrap: WrapMode = ctx.wrapMode();
      const ext = path.extname(key).slice(1).toLowerCase();
      const isMd = ext === "md" || ext === "markdown" || ext === "mdx";
      const bodyW = Math.max(8, geo.w - 2);
      const bodyH = Math.max(1, geo.h - 6);
      // bat decision, resolved once per render so the cache check, the bat
      // branch, and the recorded cache entry all agree on it.
      // st.isFile() excludes size-0 special files (symlink to /dev/zero,
      // FIFOs) whose stat size slips under the size gate but which bat
      // would drain until timeout; the tree-sitter path reads a bounded
      // slice instead.
      const useBat = !!ctx.batPreview && ctx.batEnabled?.() !== false && !ctx.isTtyMode() && st.isFile();
      // resolve the preset to the MAPPED bat theme ONCE per render: it is
      // both the cache discriminator and the value forwarded to batPreview.
      // Two unmapped presets (Aura -> GitHub) produce identical bat argv
      // (mapped theme null both times), so flipping between them must not
      // rebuild the node or respawn bat.
      const batTheme = batThemeFor(ctx.batPreset?.() ?? null);
      const cache = s.code;
      if (
        cache &&
        cache.key === key &&
        cache.mtimeMs === mtimeMs &&
        cache.size === size &&
        cache.wrap === wrap &&
        cache.width === bodyW &&
        cache.height === bodyH &&
        // markdown never uses bat, so its cache entry ignores the toggle
        // and the bat theme (its node carries neither decision)
        (cache.bat === useBat || isMd) &&
        (cache.theme === batTheme || isMd)
      ) {
        target.add(cache.node);
        return;
      }
      // cache miss on a DIFFERENT file: the old cached node was detached above
      // (kept, not destroyed) and is about to be replaced — destroy it now so
      // its native buffer frees here, not at the next GC poke
      destroyCachedNode(surface);
      // markdown gets the rich render (headings/lists/links, OSC-8
      // hyperlink chunks included) instead of a monochrome code dump.
      // The whole node — prose and fences — renders in the global mode;
      // tables keep their own word wrap (measured cells). Auto height: the
      // scroller below viewports it, so long docs scroll instead of clip.
      if (isMd) {
        const text = await readText();
        if (gen !== s.gen || text === null) return;
        const mdNode = new MarkdownRenderable(ctx.renderer, {
          id: `tfm-preview-code-${previewCodeSeq++}`,
          content: text,
          syntaxStyle,
          fg: colors.white,
          width: bodyW,
          height: "auto",
        });
        restyleMarkdownWrap(mdNode, wrap);
        const scroller = new ScrollBoxRenderable(ctx.renderer, {
          width: bodyW,
          height: bodyH,
          scrollY: true,
          scrollbarOptions: { trackOptions: scrollbarTrackColors(colors) },
        });
        scroller.add(mdNode);
        s.code = {
          key,
          mtimeMs,
          size,
          wrap,
          width: bodyW,
          height: bodyH,
          bat: useBat,
          theme: batTheme,
          node: scroller,
        };
        target.add(scroller);
        void ctx.drainIconQueue();
        return;
      }
      // bat (system binary, when present) wins over tree-sitter for
      // non-markdown text: its own theme/syntax with line numbers
      // (--style=numbers), so no gutter node. bat already wrapped/chopped
      // at bodyW, hence wrapMode "none" on the Text node. Skipped in tty
      // mode (16-color console: 256-color ANSI degrades badly) and on any
      // bat failure — both fall through to the CodeRenderable path below.
      // Privileged files fail in bat like a plain read; the readText
      // sudo-cat fallback below still covers them.
      if (useBat && ctx.batPreview) {
        const ansi = await ctx.batPreview(key, bodyW, wrap, batTheme).catch(() => null);
        if (gen !== s.gen) return;
        if (ansi) {
          // Re-stat with the same source that produced this render's sig:
          // if the file changed while bat ran, paint this text but do not
          // cache it under the stale sig — the next render respawns bat.
          let unchanged = false;
          try {
            const now = await stat(key);
            unchanged = (now.mtimeMs ?? 0) === mtimeMs && (now.size ?? 0) === size;
          } catch {}
          if (gen !== s.gen) return;
          const scroller = new ScrollBoxRenderable(ctx.renderer, {
            width: bodyW,
            height: bodyH,
            scrollY: true,
            scrollbarOptions: { trackOptions: scrollbarTrackColors(colors) },
          });
          scroller.add(
            Text({
              content: ansiToStyledText(ansi),
              width: bodyW,
              height: "auto",
              selectable: false,
              wrapMode: "none",
            }),
          );
          if (unchanged) {
            s.code = {
              key,
              mtimeMs,
              size,
              wrap,
              width: bodyW,
              height: bodyH,
              bat: useBat,
              theme: batTheme,
              node: scroller,
            };
          }
          target.add(scroller);
          void ctx.drainIconQueue();
          return;
        }
      }
      const text = await readText();
      if (gen !== s.gen || text === null) return;
      // every text body rides inside a line-number gutter (a
      // TextBufferRenderable, i.e. LineInfoProvider — the gutter counts
      // VIRTUAL lines, so it stays aligned in every wrap mode). Files
      // without a tree-sitter filetype get the same treatment: CodeRenderable
      // renders an unknown/missing filetype as unstyled theme-colored text —
      // plain code, not prose.
      // The gutter's own width measure is max(3, digits + 1 padding + 1 left
      // pad), so the body narrows by that much. A padded short file numbers
      // up to bodyH rows, so that is the digit count to reserve; a taller
      // file numbers its own lines instead.
      const sourceLines = text.split("\n").length;
      const gutterW = Math.max(3, String(Math.max(sourceLines, bodyH)).length + 2);
      const filetype = PREVIEW_FT_BY_EXT[ext];
      const scroller = new ScrollBoxRenderable(ctx.renderer, {
        width: bodyW,
        height: bodyH,
        scrollY: true,
        scrollbarOptions: { trackOptions: scrollbarTrackColors(colors) },
      });
      // real class instance (not a proxied helper) so it mounts into the live pane
      const body = new CodeRenderable(ctx.renderer, {
        content: text,
        filetype,
        fg: colors.white,
        syntaxStyle,
        baseHighlight: "default",
        // bare URLs become OSC-8 hyperlink chunks (the terminal opens
        // them natively, e.g. kitty ctrl+click) — same hook Markdown
        // uses internally for its own code blocks
        onChunks: detectLinks,
        width: Math.max(8, bodyW - gutterW),
        height: "auto",
        selectable: false,
        wrapMode: wrap,
      });
      // Blank lines appended AFTER construction so the line-number gutter runs
      // to the bottom of the viewport instead of stopping at the last real
      // line. The gutter measures to the target's virtual line count (a fixed
      // measure func — it cannot stretch to the parent), so the body must own
      // that many rows. Counted on the MEASURED row count, not the source
      // lines: wrapped lines already fill rows, and padding by logical lines
      // would push a wrapping short file past the viewport (a blank scrollable
      // tail). Each appended "\n" adds exactly one single-row line. Files at
      // least as tall as the body are left alone; markdown has no gutter.
      const pad = bodyH - body.virtualLineCount;
      if (pad > 0) body.content = text + "\n".repeat(pad);
      const gutter = new LineNumberRenderable(ctx.renderer, {
        id: `tfm-preview-code-${previewCodeSeq++}`,
        target: body,
        fg: colors.sidebarFgMuted,
      });
      // The gutter measures to the FULL virtual line count (not parent
      // constraints): in a scrollbox it scrolls in sync with the body
      // instead of running past short content — its designed use.
      scroller.add(gutter);
      s.code = { key, mtimeMs, size, wrap, width: bodyW, height: bodyH, bat: useBat, theme: batTheme, node: scroller };
      target.add(scroller);
      void ctx.drainIconQueue();
    } catch {}
  };

  const renderPreviewNow = async (): Promise<void> => {
    if (!ctx.previewEnabled()) return;
    if (!ctx.visible()) return;
    const pane = ctx.byId("tfm-preview");
    if (!pane) return;
    await renderInto(pane, "pane", { w: ctx.previewWidth(), h: ctx.termH() });
  };

  // public entry: coalesce bursts. A holding arrow key / band drag fires
  // renderPreview per step; without this each rebuild clears the pane and
  // allocates a fresh native TextBuffer per preview line.
  const schedulePreview = debounced(
    60,
    () => {
      void renderPreviewNow();
    },
    ctx.sched,
  );
  const renderPreview = (): void => {
    schedulePreview();
    // the quicklook float follows the selection like the pane (no-op while
    // closed); it debounces itself
    ctx.quicklookSession.refresh();
  };

  // the quicklook float renders this same content into its own container —
  // registered once per preview instance (the app has exactly one)
  ctx.quicklookSession.setRenderer((target, geo) => {
    void renderInto(target, "float", geo);
  });

  return { renderPreview };
};
