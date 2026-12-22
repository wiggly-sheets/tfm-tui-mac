import { Box, type MouseEvent, Text } from "@opentui/core";
import { statSync, type Stats } from "node:fs";
import path from "node:path";
import { applySurface, btnSurface, dividerRow, fit, slotBg, type UiStyle } from "./style";
import type { Theme } from "../config/config";
import { fileIconFor, fileIsImage, fileIsVideo } from "../fs/filetype";
import { canThumbVideo } from "./icons";
import type { IconSlotHandle, IconSpec, IconState, SlotElement, ThumbJob } from "./ui-slots";
import { dirWalkStats, fmtBytes, fmtDate, inodeKey, mimeLabelFor, type DirStats } from "../fs/propsinfo";
import { isAppBundle, isDarwin } from "../fs/darwin";
import { fsErrText } from "../fs/fsutil";
import { isBookmarked, loadedSystemPlaces, loadSystemPlaces, setBookmarked, type SystemPlaces } from "../fs/places";
import { adoptExternalStar, isPathStarred, lstatPath, setStarred, starExec, type StarExec } from "../fs/starred";
import { tildePath } from "../lib/uiutil";
import type { ListEntry } from "./ui-menu";
import { FLOAT_Z, type FloatOpenOpts, type Floats } from "./floats";
import { makeFloatPanel } from "./float-panel";
import { hoverEvents, IconStateIdx, toggleIconState } from "./ui-slots";
import { mountPermsEditor } from "./ui-props-perms";
import { mountTagsSection } from "./ui-tags";
import type { NotifyLevel } from "../lib/notify-level";
import type { MaybeNode, NodeLike } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";

// --- Properties dialog (floating, right-click -> Properties…): star/bookmark
// toggles, hero icon/thumbnail, nautilus-style permissions editor. Theme +
// renderer arrive via ctx (same seam as ui-dialogs); every tfm-props-* id
// must stay byte-identical for rethemeChrome. ---

// The dialog's ONE explicit state. `closed` = no dialog on screen; `open` =
// a dialog is mounted, `target` is the selection it shows (the repaint
// rebuild uses it) and `gen` is the generation of THIS dialog.
//
// The generation makes the async size walks safe: a walk resolves AFTER the
// user closed the dialog and opened another one. ONE counter, checked by
// EVERY settle, prevents the first dialog's counts from painting into the
// second one in either direction (single -> multi, multi -> single).
type PropsState = { kind: "closed"; gen: number } | { kind: "open"; gen: number; target: string | string[] };

// shared slot/thumb types live in ./ui-slots (the queue they feed) — the old
// byte-identical local mirrors drifted when ui-slots gained a field

type PropsCtx = {
  byId(id: string): MaybeNode;
  openDialog(opts: {
    id: string;
    zIndex: number;
    width: number;
    paddingDiv?: number;
    rows: () => SlotElement[];
    onClose: () => void;
  }): void;
  closeDialog(id: string): void;
  setTextOnId(nodeId: string, s: string): void;
  setOnId(id: string, fn: (n: NodeLike) => void): void;
  stripSelectable(): void;
  drainIconQueue(): void;
  drainThumbs(): void;
  pushThumbJob(job: ThumbJob): void;
  nextIconId(): string;
  escHintBtn(id: string, onClose: () => void): SlotElement;
  closeFileMenu(): void;
  // the permission-menu popup INSIDE this dialog — the wiring opens it as a
  // nested popup (the dialog stays open underneath it)
  openContextMenu(x: number, y: number, title: string, entries: ListEntry[], opts?: FloatOpenOpts): void;
  floats: Floats;
  // Optional snapshot from a just-finished loadSystemPlaces() (see ui-chrome)
  renderAll(sys?: SystemPlaces): void;
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  uiStyle(): UiStyle;
  colors(): Theme;
  home: string;
  // live terminal width: fixed-width dialogs clamp to termW-2 on narrow
  // terminals.
  termW(): number;
  makeIconSlot(
    name: string,
    states: IconState[],
    heightCells?: number,
    initialState?: number,
    onMouseDown?: (ev: MouseEvent) => void,
    statesFactory?: () => IconState[],
  ): IconSlotHandle;
  setIconState(spec: IconSpec | undefined, stateIdx: number): boolean;
  fallbackGlyphFor(name: string): string;
  cellMetrics(): { aspect: number };
  // the directory-walk seam: the aggregate size of a folder (and of a
  // multi-selection that contains folders). It resolves ASYNCHRONOUSLY, so
  // it is also the seam the generation guard is tested through.
  dirStats?(root: string): Promise<DirStats | null>;
  // the chmod seam for the permissions editor (tests gate it to hold a
  // chmod settle open past a dialog close/reopen); real fs chmod by default
  chmodFn?(path: string, mode: number): Promise<void>;
  // the star platform-exec seam (tests gate the adopt read); real exec by default
  starExecFn?: StarExec;
  // tty mode (linux console): hero falls back to the icon slot, the thumb
  // raster could never land. force-glyph does the same for buggy kitty impls.
  isTtyMode(): boolean;
  forceGlyph(): boolean;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

export const makeProps = (ctx: PropsCtx) => {
  // --- Properties dialog (floating, right-click -> Properties…) ---
  const PROPS_W = 46;
  // the design width, clamped so the panel never overflows a narrow terminal
  // (min 32 keeps the two-column rows readable)
  const propsW = (): number => Math.max(32, Math.min(PROPS_W, (ctx.termW() ?? PROPS_W) - 2));
  // the walk seam: the real dirWalkStats by default, the injected one in
  // tests (the walk resolves on its own schedule, which no test can pin)
  const statsFor = (root: string): Promise<DirStats | null> => (ctx.dirStats ? ctx.dirStats(root) : dirWalkStats(root));
  const starExecFor: StarExec = ctx.starExecFn ?? starExec;
  let propsState: PropsState = { kind: "closed", gen: 0 };

  // lifecycle (open flag, scrim removal, pointer restore) lives in the
  // shared panel factory; the generation SURVIVES the close (the next open
  // is a NEW generation, so a walk still in flight stays stale)
  type PropsOpen = { target: string | string[] };
  const panel = makeFloatPanel<PropsOpen, MaybeNode>(
    { floats: ctx.floats, byId: ctx.byId, uiStyle: ctx.uiStyle, colors: ctx.colors, setPointer: ctx.setPointer },
    {
      kind: "props",
      id: "tfm-props",
      onClose: () => {
        propsState = { kind: "closed", gen: propsState.gen };
      },
      mount: ({ target }) => {
        propsState = { kind: "open", gen: propsState.gen + 1, target };
        ctx.openDialog({
          id: "tfm-props",
          zIndex: FLOAT_Z.props,
          width: propsW(),
          paddingDiv: 4,
          rows: () => [],
          onClose: () => closeProps(),
        });
        return ctx.byId("tfm-props-panel");
      },
    },
  );
  const closeProps = (): void => {
    panel.close();
  };

  // shared preamble: floats open + the (empty) dialog skeleton + panel
  // lookup — single and multi selection open the same shell
  const openPropsDialog = (target: string | string[]): MaybeNode => {
    return panel.open({ target }) ?? null;
  };

  // the generation of the dialog on screen — every async settle captures it
  // and refuses to paint once the state moved on
  const currentGen = (): number => propsState.gen;
  const isCurrent = (gen: number): boolean => propsState.kind === "open" && propsState.gen === gen;

  const openSingle = (targetPath: string): void => {
    const colors = ctx.colors();
    const W = propsW();
    // on-disk cost: a symlink reports its own bytes, never the target's
    // (copies preserve links; broken links stay openable instead of
    // toasting "source gone")
    const st = lstatPath(targetPath);
    if (!st) {
      // right-click → Properties on a just-deleted file must say so, not blink
      ctx.notify("Can't show properties (source gone)", "properties", "error");
      return;
    }
    const isDirTarget = st.isDirectory();

    const panel = openPropsDialog(targetPath);
    if (!panel) return;

    // star & bookmark are on/off toggles AND hovers — 4 baked rasters each
    // (idx = on*1 + hover*2), plus matching wrapper-box bg swaps. The rasters
    // flatten onto the DIALOG's fill (role "float"): the dialog is filled in
    // solid + outline-partial, so the chrome role would bake a canvas-colored
    // square into the panel.
    const propsToggleStates = (): IconState[] => [
      { fg: colors.sidebarFgMuted, bg: slotBg(ctx.uiStyle(), colors, colors.sidebarBg, "float") },
      { fg: colors.accent, bg: slotBg(ctx.uiStyle(), colors, colors.sidebarBg, "float") },
      { fg: colors.sidebarFgMuted, bg: colors.hoverBg },
      { fg: colors.accent, bg: colors.hoverBg },
    ];
    const propsTogglePaint = (btnId: string, spec: IconSpec | undefined, on: boolean, hover: boolean) => {
      ctx.setIconState(spec, toggleIconState(on, hover));
      try {
        const n = ctx.byId(btnId);
        if (n) applySurface(n, btnSurface(ctx.uiStyle(), colors, hover, colors.sidebarBg));
      } catch {}
    };

    let starTouched = false;
    const starSlot = ctx.makeIconSlot("star", propsToggleStates(), 1, 0, () => {
      starTouched = true;
      starred = !starred;
      const attempted = starred;
      const toggleGen = currentGen();
      propsTogglePaint("tfm-props-star", starSlot.spec, starred, starHover);
      // optimistic paint, honest settle: setStarred resolves false when the
      // platform write failed (and has already rolled the registry back), so
      // revert the icon and say so — guarded like the adopt settle below: a
      // superseded dialog drops the paint, and a later click that already
      // moved the toggle on keeps its newer value.
      void setStarred({ exec: starExecFor }, targetPath, attempted).then((ok) => {
        if (ok || !isCurrent(toggleGen)) return;
        if (starred === attempted) {
          starred = !attempted;
          propsTogglePaint("tfm-props-star", starSlot.spec, starred, starHover);
        }
        ctx.notify("star write failed", "properties", "error");
      });
    });
    let starHover = false;
    let starred = isPathStarred(targetPath);
    if (starred) ctx.setIconState(starSlot.spec, IconStateIdx.Active);
    // adopt stars made outside tfm (Finder tags / gio metadata); the read
    // degrades silently when the platform tooling is missing. The settle is
    // generation-guarded like every other settle in this dialog, and a
    // manual toggle during the read wins too: adoptExternalStar re-reads
    // currentStarred() at resolve time and adds the registry entry itself,
    // so once the generation moved on (or the user toggled) the callback
    // reports "already settled" (true) to stop that add, and the guard
    // below drops the result instead of repainting a dead dialog.
    const adoptGen = currentGen();
    void adoptExternalStar({ exec: starExecFor }, targetPath, () => starTouched || !isCurrent(adoptGen) || starred)
      .then((now) => {
        if (!isCurrent(adoptGen) || starTouched) return;
        starred = now;
        ctx.setIconState(starSlot.spec, toggleIconState(starred, starHover));
      })
      .catch(() => {});
    // folders can be bookmarked (gtk bookmarks → sidebar); files can't.
    // created unconditionally like starSlot — just not rendered for files
    let bmHover = false;
    let bookmarked = isBookmarked(targetPath, loadedSystemPlaces());
    const bmSlot = ctx.makeIconSlot("bookmark", propsToggleStates(), 1, toggleIconState(bookmarked, false), () => {
      const attempted = !bookmarked;
      bookmarked = attempted;
      propsTogglePaint("tfm-props-bm", bmSlot.spec, bookmarked, bmHover);
      let written = false;
      void setBookmarked(targetPath, attempted)
        .then(() => {
          written = true;
          return loadSystemPlaces();
        })
        .then((sys) => ctx.renderAll(sys))
        .catch((err) => {
          ctx.notify(
            written
              ? `Sidebar reload failed (${fsErrText(err)})`
              : `Bookmark ${attempted ? "add" : "remove"} failed (${fsErrText(err)})`,
            "bookmark",
            "error",
          );
          // a failed write leaves the file untouched: put the icon back,
          // unless a later click already moved the toggle on
          if (!written && bookmarked === attempted) {
            bookmarked = !attempted;
            propsTogglePaint("tfm-props-bm", bmSlot.spec, bookmarked, bmHover);
          }
          ctx.renderAll();
        });
    });
    panel.add(
      Box(
        { width: "100%", height: 1, flexDirection: "row", alignItems: "center" },
        (() => {
          const b = Box(
            {
              id: "tfm-props-star",
              paddingLeft: 1,
              ...btnSurface(ctx.uiStyle(), colors, false, colors.sidebarBg),
              ...hoverEvents((on) => {
                starHover = on;
                propsTogglePaint("tfm-props-star", starSlot.spec, starred, on);
              }, ctx.setPointer),
            },
            starSlot.el,
          );
          return b;
        })(),
        ...(isDirTarget
          ? [
              Box(
                {
                  id: "tfm-props-bm",
                  paddingLeft: 1,
                  ...btnSurface(ctx.uiStyle(), colors, false, colors.sidebarBg),
                  ...hoverEvents((on) => {
                    bmHover = on;
                    propsTogglePaint("tfm-props-bm", bmSlot.spec, bookmarked, on);
                  }, ctx.setPointer),
                },
                bmSlot.el,
              ),
            ]
          : []),
        Box({ flexGrow: 1 }),
        ctx.escHintBtn("tfm-esc-props", closeProps),
      ),
    );

    // hero: big category icon below the title, or the actual picture for images
    const iconName = isDirTarget ? "folder" : fileIconFor(targetPath);
    const ICON_H = 6;
    const { aspect } = ctx.cellMetrics();
    const heroW = Math.max(1, Math.round(aspect * ICON_H));
    const isVideo = !isDirTarget && fileIsVideo(targetPath);
    // links probe-held like the grid: st is lstat, so its size/mtime are the
    // LINK's own — gating or keying on them let an oversize target slip the
    // cap and served a link-stat-keyed raster after the target was edited.
    // The drain's probeThumbStat follows the link and decides size/identity.
    const probeLink = st.isSymbolicLink();
    const wantsThumb =
      !ctx.isTtyMode() &&
      !ctx.forceGlyph() &&
      !isDirTarget &&
      (fileIsImage(targetPath) || (isVideo && canThumbVideo())) &&
      (probeLink || (st.size > 0 && st.size <= 26214400));
    let heroEl: SlotElement;
    if (wantsThumb) {
      const slotId = ctx.nextIconId();
      // flex row + center, exactly like the grid/list thumb slots: the raster
      // is narrower than the slot when the image aspect differs from the cell
      // aspect, and without this it sits left-aligned instead of centered
      heroEl = Box({ id: slotId, width: heroW, height: ICON_H, flexDirection: "row", justifyContent: "center" });
      ctx.pushThumbJob({
        slotId,
        path: targetPath,
        // grid probe placeholders (0/0): the drain replaces both from the
        // follow-stat before rasterizing, so the raster keys on the target
        ...(probeLink ? { probe: targetPath } : {}),
        mtimeMs: probeLink ? 0 : (st.mtimeMs ?? 0),
        size: probeLink ? 0 : st.size,
        wCells: heroW,
        hCells: ICON_H,
        bg: slotBg(ctx.uiStyle(), colors, colors.sidebarBg, "float"),
        vector: targetPath.toLowerCase().endsWith(".svg"),
        video: isVideo,
        fallbackGlyph: ctx.fallbackGlyphFor(iconName),
        priority: true,
      });
    } else {
      heroEl = ctx.makeIconSlot(
        iconName,
        [{ fg: colors.white, bg: slotBg(ctx.uiStyle(), colors, colors.sidebarBg, "float") }],
        ICON_H,
      ).el;
    }
    panel.add(
      Box(
        {
          width: "100%",
          height: ICON_H + 1,
          flexDirection: "row",
          justifyContent: "center",
          alignItems: "center",
          // kitty rasters are fixed pixel surfaces (cell box minus the 2px
          // bleed inset) anchored at the slot's top-left, so they read one
          // cell right of the flex-centered box — nudge the whole hero left
          paddingRight: 2,
        },
        heroEl,
      ),
    );
    // one blank row of breathing room between the hero and the filename
    // (a plain " " measures empty — the nbsp forces the row to lay out)
    panel.add(Box({ width: "100%", height: 1 }, Text({ content: "\u00A0" })));
    panel.add(
      Box(
        { width: "100%", height: 1, flexDirection: "row", justifyContent: "center", paddingLeft: 1, paddingRight: 1 },
        Text({
          content: fit(path.basename(targetPath), W - 4),
          fg: colors.white,
        }),
      ),
    );
    panel.add(
      Box(
        { width: "100%", height: 1, flexDirection: "row", justifyContent: "center", paddingLeft: 1, paddingRight: 1 },
        Text({
          id: "tfm-props-size",
          content: isDirTarget ? "calculating…" : `${fmtBytes(st.size ?? 0)} (${st.size ?? 0} bytes)`,
          fg: colors.accent,
        }),
      ),
    );
    panel.add(
      Box(
        { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
        Text({ content: ` ${dividerRow("~", W)}`, fg: colors.divider }),
      ),
    );

    const row = (label: string, value: string, id?: string) => {
      const v = String(value);
      return Box(
        { width: "100%", height: 1, flexDirection: "row", paddingLeft: 1 },
        Text({ content: ` ${label}`.padEnd(12), fg: colors.sidebarFgMuted }),
        Text({
          ...(id ? { id } : {}),
          content: fit(v, W - 14),
          fg: colors.white,
        }),
      );
    };

    if (isDirTarget) {
      // generation guard: closing and reopening Properties must not paint
      // THIS walk's stats into the new dialog (one counter, every path)
      const walkGen = currentGen();
      void statsFor(targetPath).then((s) => {
        if (!isCurrent(walkGen)) return;
        const n = ctx.byId("tfm-props-size");
        if (!n) return;
        try {
          n.content = s
            ? `${fmtBytes(s.bytes)} · ${s.files} files · ${s.folders} folders`
            : // dirWalkStats gives up past 200k entries (null) — say that
              // instead of a bare word that reads like a bug
              "200k+ entries — too large to scan";
        } catch {}
      });
    }
    panel.add(
      row(
        "type",
        isDirTarget
          ? isDarwin() && isAppBundle(targetPath)
            ? "application/x-mac-application"
            : "inode/directory"
          : mimeLabelFor(targetPath),
      ),
    );
    panel.add(row("location", tildePath(path.dirname(targetPath), ctx.home)));
    panel.add(row("modified", fmtDate(st.mtimeMs)));
    panel.add(row("accessed", fmtDate(st.atimeMs)));

    // --- nautilus-style permissions editor: widget + state live in
    // ./ui-props-perms (perm-class menu, exec checkbox, chmod plumbing) ---
    // chmod follows symlinks (its refresh statSync does too), so the editor
    // state must come from the FOLLOW stat for a resolvable link -- a link's
    // own 0777 mode would paint rw/run for every class and fake an exec bit.
    // A dangling link has no chmodable target (chmod would ENOENT): no editor.
    let permSt: Stats | null = st;
    let permIsDir = isDirTarget;
    if (st.isSymbolicLink()) {
      try {
        permSt = statSync(targetPath);
        permIsDir = permSt.isDirectory();
      } catch {
        permSt = null;
      }
    }
    const permsGen = currentGen();
    if (permSt)
      mountPermsEditor(
        {
          byId: ctx.byId,
          setTextOnId: ctx.setTextOnId,
          setOnId: ctx.setOnId,
          openContextMenu: ctx.openContextMenu,
          closeFileMenu: ctx.closeFileMenu,
          notify: ctx.notify,
          uiStyle: ctx.uiStyle,
          colors: () => colors,
          makeIconSlot: ctx.makeIconSlot,
          setPointer: ctx.setPointer,
        },
        {
          panel,
          targetPath,
          st: permSt,
          isDirTarget: permIsDir,
          row,
          // generation guard for the chmod settle (same pattern as the walks)
          isCurrent: () => isCurrent(permsGen),
          chmodFn: ctx.chmodFn,
        },
      );
    // Finder tags (macOS only — the helper no-ops elsewhere)
    mountTagsSection(
      {
        byId: ctx.byId,
        setOnId: ctx.setOnId,
        colors: () => colors,
        uiStyle: ctx.uiStyle,
        setPointer: ctx.setPointer,
      },
      panel,
      [targetPath],
    );
    ctx.stripSelectable();
    void ctx.drainIconQueue();
    void ctx.drainThumbs();
  };

  // --- multi-selection properties: count + aggregate size + capped name
  // list; no star/bookmark/perms (those are per-file semantics) ---
  const PROPS_LIST_MAX = 6;

  const openMulti = (items: { path: string; st: Stats }[], target: string | string[]): void => {
    const colors = ctx.colors();
    const W = propsW();
    const panel = openPropsDialog(target);
    if (!panel) return;

    panel.add(
      Box(
        { width: "100%", height: 1, flexDirection: "row" },
        Box({ flexGrow: 1 }),
        ctx.escHintBtn("tfm-esc-props", closeProps),
      ),
    );

    const ICON_H = 6;
    const heroEl = ctx.makeIconSlot(
      "select-all",
      [{ fg: colors.white, bg: slotBg(ctx.uiStyle(), colors, colors.sidebarBg, "float") }],
      ICON_H,
    ).el;
    panel.add(
      Box(
        {
          width: "100%",
          height: ICON_H + 1,
          flexDirection: "row",
          justifyContent: "center",
          alignItems: "center",
          // same raster offset as the single-file hero (see above)
          paddingRight: 2,
        },
        heroEl,
      ),
    );
    panel.add(
      Box(
        { width: "100%", height: 1, flexDirection: "row", justifyContent: "center", paddingLeft: 1, paddingRight: 1 },
        Text({ content: `${items.length} items selected`, fg: colors.white }),
      ),
    );
    panel.add(
      Box(
        { width: "100%", height: 1, flexDirection: "row", justifyContent: "center", paddingLeft: 1, paddingRight: 1 },
        Text({ id: "tfm-props-size", content: "calculating…", fg: colors.accent }),
      ),
    );
    panel.add(
      Box(
        { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
        Text({ content: ` ${dividerRow("~", W)}`, fg: colors.divider }),
      ),
    );

    // aggregate size: files are already stat'd, folders walk async (same
    // settle-guarded byId update as the single-dir flow)
    let totalBytes = 0;
    let nFiles = 0;
    let nFolders = 0;
    const dirPaths: string[] = [];
    // Stats arrive via lstat (openProperties), so links never masquerade as
    // dirs here; bodies shared by hardlinks count once, like the status bar.
    const seen = new Set<string>();
    for (const it of items) {
      if (it.st.isDirectory()) dirPaths.push(it.path);
      else {
        const k = inodeKey(it.st);
        if (!seen.has(k)) {
          seen.add(k);
          totalBytes += it.st.size ?? 0;
        }
        nFiles++;
      }
    }
    // the generation of THIS dialog — the walk below resolves long after the
    // user may have closed it and opened another one
    const walkGen = currentGen();
    const settle = (): void => {
      if (!isCurrent(walkGen)) return;
      const n = ctx.byId("tfm-props-size");
      if (n) {
        const counts = dirPaths.length ? ` · ${nFiles} files · ${nFolders} folders` : ` · ${nFiles} files`;
        try {
          n.content = `${fmtBytes(totalBytes)}${counts}`;
        } catch {}
      }
    };
    if (dirPaths.length) {
      void Promise.all(dirPaths.map((d) => statsFor(d))).then((walks) => {
        for (const s of walks) {
          if (s) {
            totalBytes += s.bytes;
            nFiles += s.files;
            nFolders += s.folders;
          }
        }
        settle();
      });
    } else {
      settle();
    }

    const shown = items.slice(0, PROPS_LIST_MAX);
    for (const it of shown) {
      panel.add(
        Box(
          { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
          Text({
            content: (() => {
              const s = ` ${path.basename(it.path)}`;
              return fit(s, W - 1);
            })(),
            fg: colors.white,
          }),
        ),
      );
    }
    if (items.length > PROPS_LIST_MAX) {
      panel.add(
        Box(
          { width: "100%", height: 1, paddingLeft: 1, paddingRight: 1 },
          Text({ content: ` …and ${items.length - PROPS_LIST_MAX} more`, fg: colors.sidebarFgMuted }),
        ),
      );
    }
    // Finder tags apply to the whole selection (macOS only; no-op elsewhere)
    mountTagsSection(
      {
        byId: ctx.byId,
        setOnId: ctx.setOnId,
        colors: () => colors,
        uiStyle: ctx.uiStyle,
        setPointer: ctx.setPointer,
      },
      panel,
      items.map((it) => it.path),
    );
    ctx.stripSelectable();
    void ctx.drainIconQueue();
  };

  const openProperties = (target: string | string[]): void => {
    if (!Array.isArray(target)) {
      openSingle(target);
      return;
    }
    const stats: { path: string; st: Stats }[] = [];
    for (const p of target) {
      const st = lstatPath(p);
      if (st) stats.push({ path: p, st });
    }
    // nothing survives (all sources vanished since the selection was made):
    // say so instead of a silent no-op
    if (stats.length === 0) {
      ctx.notify("Can't show properties (source gone)", "properties", "error");
      return;
    }
    const only = stats[0];
    if (stats.length === 1 && only) {
      openSingle(only.path);
      return;
    }
    // the ORIGINAL selection is the retained target: the repaint re-filters
    // it, so a path that vanished in the meantime simply drops out
    if (stats.length > 1) openMulti(stats, target);
  };

  // theme-switch repaint while open: rebuild with the retained target (live
  // colors throughout — icon slots, rows, perms, tags). Only the tag field
  // holds user input, so a theme flip mid-type drops the unsubmitted tag; the
  // perm-class cursor popup above the dialog (if any) closes with the rebuild
  // by floats policy.
  const repaint = (): void => {
    if (propsState.kind !== "open" || !panel.isOpen()) return;
    const target = propsState.target;
    try {
      closeProps();
    } catch {}
    try {
      openProperties(target);
    } catch {}
  };

  return { openProperties, closeProps, isOpen: () => panel.isOpen(), repaint };
};
