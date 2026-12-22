// --- Toolbar: back/fwd nav buttons, breadcrumb path row (with the double-click
// inline path editor), sort + search buttons — as a factory with injected
// callbacks (same seam as ui-chrome.ts). The search QUERY state lives in
// ./search and the keyboard router in ./keymap; this module owns the
// pathEditMode flag and the hover-button raster/surface plumbing. ---

import path from "node:path";
import os from "node:os";
import { statSync } from "node:fs";
import { Box, type CliRenderer, Input, InputRenderable, type KeyEvent, type MouseEvent, Text } from "@opentui/core";
import { applySurface, btnSurface, type UiStyle } from "./style";
import type { Theme } from "../config/config";
import { RECENT_URI, STARRED_URI, isVirtualUri } from "../fs/uri";
import { archiveUri, parseArchiveUri } from "../app/archive-nav";
import type { IconSlotHandle, IconSpec, IconState, SlotElement } from "./ui-slots";
import { hoverEvents, iconButton, navIconState, toggleIconState } from "./ui-slots";
import type { ListEntry } from "./ui-menu";
import type { NotifyLevel } from "../lib/notify-level";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";

export type MakeIconSlotFn = (
  name: string,
  states: IconState[],
  heightCells?: number,
  initialState?: number,
  onMouseDown?: (ev: MouseEvent) => void,
  statesFactory?: () => IconState[],
) => IconSlotHandle;

type ToolbarCtx = {
  // per-pane id prefix ("tfm-p0-"/"tfm-p1-") — dual pane builds one toolbar
  // instance per pane, so every node id must be unique across the registry
  prefix: string;
  renderer(): CliRenderer;
  byId(id: string): MaybeNode;
  // destroys the removed children's native buffers too — never a detach-only
  // sweep, or every crumb rebuild defers its TextBuffers to the GC poke.
  // `keep` is removed but not destroyed (the live path editor survives a
  // rebuild while keeping its typed value and cursor).
  destroyChildren(node: unknown, keep?: unknown): void;
  stripSelectable(): void;
  uiStyle(): UiStyle;
  // live theme — always read through the getter, never captured
  colors(): Theme;
  makeIconSlot: MakeIconSlotFn;
  setIconState(spec: IconSpec, index: number): void;
  closeFileMenu(): void;
  blurTerminal(): void;
  // focus this toolbar's pane on any press (deferred: grid wires after chrome)
  focusPane(): void;
  navigate(dir: string): void;
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  canBack(): boolean;
  canFwd(): boolean;
  goBack(): void;
  goFwd(): void;
  openContextMenu(x: number, y: number, title: string, entries: ListEntry[]): void;
  sortEntries(): ListEntry[];
  cwd(): string;
  home: string;
  // transparent-bg force: toolbar rest fills clear so the terminal shows
  // through.
  transparentForce(): boolean;
  // per-navigate directory-bar animation: renderCrumbs calls this with the ids
  // of ONLY the newly appeared crumbs after rebuilding for a changed cwd
  // (first build + same-target rebuilds pass nothing and stay silent). Wired
  // to the dir-bar animator in wireChrome.
  animateCrumbs(ids: string[]): void;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
  // live type-to-search box (see ./search): Hiding MUST clear the query + blur
  // through the search module, or the hidden-but-focused Input keeps filtering
  // invisibly.
  searchVisible(): boolean;
  clearSearch(): void;
};

// path-bar commit check: virtual places always navigate; real paths must be
// existing dirs (navigate() silently ignores the rest). Pure for tests — the
// widget decides whether to stay in the edit on false.
export const isNavigableTarget = (target: string): boolean => {
  if (isVirtualUri(target)) return true;
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
};

// --- Breadcrumb model (pure, so archive and real-path handling are testable
// without mounting). A crumb is one clickable segment: `target` is what a
// click navigates to. A real path gets base + segments; a virtual place gets
// one crumb; an archive cwd shows its real location, a crumb for the archive
// file, then the inner dirs — never `path.resolve` on a URI (that glued the
// archive onto process.cwd() and rendered the launch dir in the path bar). ---
export type Crumb = { label: string; icon?: string; target: string };

const dirChain = (dir: string, home: string, host: string): Crumb[] => {
  const abs = path.resolve(dir);
  const inHome = abs === home || abs.startsWith(home + path.sep);
  const baseLabel = inHome ? "Home" : host;
  const baseIcon = inHome ? "home" : "desktop-tower";
  const basePath = inHome ? home : "/";
  const rest = path.relative(basePath, abs).split(path.sep).filter(Boolean);
  return [
    { label: baseLabel, icon: baseIcon, target: basePath },
    ...rest.map((seg, i) => ({ label: seg, target: path.join(basePath, ...rest.slice(0, i + 1)) })),
  ];
};

export const buildCrumbs = (cwd: string, home: string, host: string): Crumb[] => {
  if (cwd === RECENT_URI) return [{ label: "Recent", icon: "clock", target: cwd }];
  if (cwd === STARRED_URI) return [{ label: "Starred", icon: "star", target: cwd }];
  const archive = parseArchiveUri(cwd);
  if (archive) {
    const inner = archive.inner ? archive.inner.split("/").filter(Boolean) : [];
    return [
      ...dirChain(path.dirname(archive.archive), home, host),
      { label: path.basename(archive.archive), icon: "zip-box", target: archiveUri(archive.archive) },
      ...inner.map((seg, i) => ({
        label: seg,
        target: archiveUri(archive.archive, inner.slice(0, i + 1).join("/")),
      })),
    ];
  }
  return dirChain(cwd, home, host);
};

// animation targets inside one toolbar (ids are prefix-namespaced per pane).
// Crumb ids are dense (`crumb-0..N`), so the probe stops at the first miss;
// the cap keeps a never-missing registry from looping forever. Only existing
// nodes are returned — the animator skips the rest anyway, but callers
// (startup cascade order asserts) want the resolved list. The cap grows past
// the first miss on consecutive misses (deep macOS/FUSE paths) so a >128-segment
// breadcrumb isn't silently truncated.
export const crumbItemIds = (byId: (id: string) => MaybeNode, prefix: string, cap = 128): string[] => {
  const ids: string[] = [];
  let consecutive = 0;
  for (let i = 0; i < cap; i++) {
    let n: MaybeNode = null;
    try {
      n = byId(`${prefix}crumb-${i}`);
    } catch {
      n = null;
    }
    if (!n) {
      consecutive++;
      if (consecutive >= 2) break;
      continue;
    }
    consecutive = 0;
    ids.push(`${prefix}crumb-${i}`);
  }
  return ids;
};

// left-to-right cascade order: nav buttons, crumbs, sort + search buttons
export const toolbarItemIds = (byId: (id: string) => MaybeNode, prefix: string, cap = 128): string[] => {
  const live = (id: string): boolean => {
    try {
      return !!byId(id);
    } catch {
      return false;
    }
  };
  return [
    `${prefix}nav-back`,
    `${prefix}nav-fwd`,
    ...crumbItemIds(byId, prefix, cap),
    `${prefix}sort-btn`,
    `${prefix}search-btn`,
  ].filter(live);
};

// --- generic hover button: two baked rasters (normal/hover bg), wrapper box
// bg matches so the padding cells track the raster. A standalone factory (not
// a closure over one toolbar's ctx) because the global toolbar strip reuses
// the EXACT same plumbing — one visual language for both rows. `focusPane` is
// optional: the per-pane toolbar focuses its pane on press, the global strip
// has no pane to focus.
export type HoverBtnCtx = {
  byId(id: string): MaybeNode;
  colors(): Theme;
  uiStyle(): UiStyle;
  makeIconSlot: MakeIconSlotFn;
  setIconState(spec: IconSpec, index: number): void;
  transparentForce(): boolean;
  setPointer(style: PointerStyle): void;
  focusPane?(): void;
};

export const makeHoverBtn = (
  btnCtx: HoverBtnCtx,
  id: string,
  iconName: string,
  onMouseDown: (ev: MouseEvent) => void,
  // hover side effect (the global strip writes the item label to the status
  // bar); absent = paint only
  onHover?: (hover: boolean) => void,
): SlotElement => {
  const tForce = () => (btnCtx.transparentForce() ? "force" : undefined);
  const states = (): IconState[] => [
    { fg: btnCtx.colors().sidebarFg, bg: btnCtx.colors().bg },
    { fg: btnCtx.colors().sidebarFg, bg: btnCtx.colors().hoverBg },
  ];
  const slot = btnCtx.makeIconSlot(iconName, states(), 1, 0, undefined, states);
  const paint = (on: boolean) => {
    btnCtx.setIconState(slot.spec, toggleIconState(on, false));
    try {
      const n = btnCtx.byId(id);
      if (n) applySurface(n, btnSurface(btnCtx.uiStyle(), btnCtx.colors(), on, undefined, tForce()));
    } catch {}
    onHover?.(on);
  };
  return iconButton({
    id,
    slot: slot.el,
    surface: btnSurface(btnCtx.uiStyle(), btnCtx.colors(), false, undefined, tForce()),
    paint,
    setPointer: btnCtx.setPointer,
    onMouseDown: (ev: MouseEvent) => {
      btnCtx.focusPane?.();
      onMouseDown(ev);
    },
  });
};

export const makeToolbar = (ctx: ToolbarCtx) => {
  const { makeIconSlot, setIconState } = ctx;
  // transparent-bg force as a surface-seam value (absent = today's behavior)
  const tForce = () => (ctx.transparentForce() ? "force" : undefined);
  // every node id in this pane's toolbar is namespaced so two instances can
  // coexist in the global renderable registry
  const id = (name: string): string => `${ctx.prefix}${name}`;

  // --- nav buttons: 4 baked rasters each (enabled/disabled × normal/hover;
  // bg baked into the png so the wrapper box bg must swap in lockstep) ---
  const navSpecs: Record<string, IconSpec | undefined> = {
    [id("nav-back")]: undefined,
    [id("nav-fwd")]: undefined,
  };
  const navHover: Record<string, boolean> = {};

  const navBtnBg = (btnId: string) => {
    try {
      const n = ctx.byId(btnId);
      if (n) applySurface(n, btnSurface(ctx.uiStyle(), ctx.colors(), !!navHover[btnId], undefined, tForce()));
    } catch {}
  };

  const makeNavButton = (key: "nav-back" | "nav-fwd", iconName: string, onActivate: () => void) => {
    const btnId = id(key);
    const states = (): IconState[] => [
      { fg: ctx.colors().sidebarFg, bg: ctx.colors().bg },
      { fg: ctx.colors().sidebarFgMuted, bg: ctx.colors().bg },
      { fg: ctx.colors().sidebarFg, bg: ctx.colors().hoverBg },
      { fg: ctx.colors().sidebarFgMuted, bg: ctx.colors().hoverBg },
    ];
    const slot = makeIconSlot(iconName, states(), 1, 0, undefined, states);
    navSpecs[btnId] = slot.spec;
    return Box(
      {
        id: btnId,
        height: 1,
        width: 3,
        justifyContent: "center",
        ...btnSurface(ctx.uiStyle(), ctx.colors(), false, undefined, tForce()),
        onMouseDown: () => {
          ctx.focusPane();
          ctx.closeFileMenu();
          onActivate();
        },
        ...hoverEvents((on) => {
          navHover[btnId] = on;
          refreshNav();
        }, ctx.setPointer),
      },
      slot.el,
    );
  };

  const refreshNav = () => {
    const setBtn = (btnId: string, on: boolean) => {
      const spec = navSpecs[btnId];
      if (!spec) return;
      setIconState(spec, navIconState(on, !!navHover[btnId]));
      navBtnBg(btnId);
    };
    setBtn(id("nav-back"), ctx.canBack());
    setBtn(id("nav-fwd"), ctx.canFwd());
  };

  // retheme helper: box bg must track the new palette between raster swaps
  const repaintButtons = (): void => {
    for (const key of ["nav-back", "nav-fwd", "search-btn", "sort-btn"]) {
      const btnId = id(key);
      try {
        const n = ctx.byId(btnId);
        if (n) applySurface(n, btnSurface(ctx.uiStyle(), ctx.colors(), !!navHover[btnId], undefined, tForce()));
      } catch {}
    }
  };

  // --- breadcrumbs + inline path edit ---
  const crumbSep = () => Text({ content: " › ", fg: ctx.colors().sidebarFgMuted });

  let pathEditMode = false;
  let crumbClickAt = 0;
  // double-click-to-edit is PER CRUMB: two fast clicks on DIFFERENT crumbs
  // (breadcrumb hopping) must each navigate, not open the path editor
  let lastClickCrumb = -1;
  // per-navigate animation guard: the crumb TARGETS last built for. Null
  // until the first build (which only records — the startup intro covers
  // boot). On rebuild the shared target prefix stays put and only the suffix
  // past the first divergence replays — drilling down animates just the new
  // crumbs, going up animates nothing, same-target rebuilds (retheme,
  // watcher, search, path edit) stay instant.
  let lastCrumbTargets: string[] | null = null;
  // renderAll calls renderCrumbs on EVERY repaint (plus the retheme hooks):
  // without this guard an unchanged path cleared and recreated every crumb and
  // slot (fallback-glyph flash + raster churn), and an in-progress path edit
  // had its value/cursor reset each pass. Same signature guard as renderSidebar.
  let lastCrumbsSig: string | null = null;
  // the container the signature describes: a remounted row must rebuild even
  // when the cwd/theme are unchanged
  let lastCrumbsBox: MaybeNode = null;

  const exitPathEdit = () => {
    if (!pathEditMode) return;
    pathEditMode = false;
    // the editor is gone — default (stale-until-move, same rule as menus)
    ctx.setPointer("default");
    renderCrumbs();
  };

  const enterPathEdit = () => {
    if (pathEditMode) return;
    ctx.blurTerminal();
    pathEditMode = true;
    // the editor owns the keyboard now — text pointer until it lands
    ctx.setPointer("text");
    renderCrumbs();
  };

  const renderCrumbs = () => {
    const box = ctx.byId(id("crumbs"));
    if (!box) return;
    // hostname (the base crumb outside $HOME) is process-stable, so it is not
    // part of the signature
    const sig = JSON.stringify([
      ctx.cwd(),
      pathEditMode,
      ctx.uiStyle(),
      ctx.colors(),
      ctx.transparentForce(),
      ctx.home,
    ]);
    if (sig === lastCrumbsSig && box === lastCrumbsBox) return;
    lastCrumbsSig = sig;
    lastCrumbsBox = box;

    if (pathEditMode) {
      // resolve BEFORE the sweep: destroyChildren removes every child, so a
      // lookup afterwards always misses. Keep the live editor through the
      // rebuild so typed text and the cursor survive a signature change
      // (cwd/theme flip while editing).
      const existing = ctx.byId(id("path-input"));
      ctx.destroyChildren(box, existing);
      // construct only on a miss: both branches share this binding, and a
      // `let` would lose its narrowing inside the enter handler
      const input =
        existing ??
        new InputRenderable(ctx.renderer(), {
          id: id("path-input"),
          flexGrow: 1,
          value: isVirtualUri(ctx.cwd()) ? ctx.cwd() : path.resolve(ctx.cwd()),
          backgroundColor: ctx.colors().accentBg,
          focusedBackgroundColor: ctx.colors().accentBg,
          textColor: ctx.colors().white,
        });
      // re-add on both paths: the sweep detached even the kept editor
      box.add(input);
      if (!existing) {
        // real class instance: proxied composition nodes don't mount under an
        // already-mounted parent
        input.on?.("enter", () => {
          const target = String(input.value ?? "").replace(/^~(?=\/|$)/, ctx.home);
          // validate before leaving the edit: navigate() silently ignores
          // non-dirs, which used to eat the keystroke with zero feedback.
          // Stay in the edit on failure so the path can be fixed in place.
          if (!isNavigableTarget(target)) {
            ctx.notify(`No such folder: ${target}`, "navigate", "error");
            return;
          }
          pathEditMode = false;
          ctx.setPointer("default");
          renderCrumbs();
          ctx.navigate(target);
        });
        // focused editors can consume keys before the global handler; intercept
        // escape at the source so it always cancels
        const prevHandler = input.handleKeyPress?.bind(input);
        input.handleKeyPress = (key: KeyEvent) => {
          if (key?.name === "escape") {
            exitPathEdit();
            return true;
          }
          return prevHandler ? prevHandler(key) : false;
        };
      }
      // reuse keeps the typed value and cursor untouched
      try {
        input.visible = true;
      } catch {}
      setTimeout(() => {
        try {
          input.focus();
        } catch {}
      }, 20);
      ctx.stripSelectable();
      return;
    }

    // rebuild crumbs from scratch — appending would duplicate them every nav
    ctx.destroyChildren(box);

    const crumbs = buildCrumbs(ctx.cwd(), ctx.home, os.hostname());

    crumbs.forEach((c, i) => {
      const current = i === crumbs.length - 1;
      const fg = current ? ctx.colors().white : ctx.colors().sidebarFgMuted;
      // clickable crumbs get hover feedback: baked raster swap + box bg swap
      const iconStates = current
        ? [{ fg, bg: ctx.colors().bg }]
        : [
            { fg, bg: ctx.colors().bg },
            { fg: ctx.colors().white, bg: ctx.colors().hoverBg },
          ];
      const iconSlot = c.icon ? makeIconSlot(c.icon, iconStates, 1) : null;
      const paintHover = (on: boolean) => {
        if (iconSlot && !current) setIconState(iconSlot.spec, toggleIconState(on, false));
        try {
          const n = ctx.byId(id(`crumb-${i}`));
          if (n) applySurface(n, btnSurface(ctx.uiStyle(), ctx.colors(), on && !current, undefined, tForce()));
        } catch {}
      };
      const crumb = Box(
        {
          id: id(`crumb-${i}`),
          height: 1,
          flexDirection: "row",
          alignItems: "center",
          columnGap: 1,
          ...btnSurface(ctx.uiStyle(), ctx.colors(), false, undefined, tForce()),
          ...(current
            ? {}
            : {
                onMouseDown: () => {
                  ctx.focusPane();
                  ctx.closeFileMenu();
                  // double-click-to-edit is per crumb: two fast clicks on
                  // DIFFERENT crumbs (breadcrumb hopping) must each navigate
                  const now = Date.now();
                  if (now - crumbClickAt < 350 && lastClickCrumb === i) {
                    crumbClickAt = 0;
                    lastClickCrumb = -1;
                    enterPathEdit();
                  } else {
                    crumbClickAt = now;
                    lastClickCrumb = i;
                    ctx.navigate(c.target);
                  }
                },
                ...hoverEvents(paintHover, ctx.setPointer),
              }),
        },
        ...(iconSlot ? [iconSlot.el] : []),
        Text({ content: c.label, fg }),
      );
      box.add(crumb);
      if (i < crumbs.length - 1) box.add(crumbSep());
    });

    const targets = crumbs.map((c) => c.target);
    if (lastCrumbTargets === null) {
      lastCrumbTargets = targets;
    } else {
      let common = 0;
      while (
        common < lastCrumbTargets.length &&
        common < targets.length &&
        lastCrumbTargets[common] === targets[common]
      )
        common++;
      lastCrumbTargets = targets;
      if (common < targets.length) {
        try {
          ctx.animateCrumbs(targets.slice(common).map((_, k) => id(`crumb-${common + k}`)));
        } catch {}
      }
    }
  };

  // --- generic hover button: two baked rasters (normal/hover bg), wrapper box
  // bg matches so the padding cells track the raster ---
  const hoverBtn = (id: string, iconName: string, onMouseDown: (ev: MouseEvent) => void): SlotElement =>
    makeHoverBtn(ctx, id, iconName, onMouseDown);

  const makeSearch = () => {
    const wrap = Box({ id: id("search-wrap"), height: 1, flexDirection: "row" });

    const input = Input({
      id: id("search"),
      width: 16,
      visible: false,
      // live substring filter; honors the show-hidden toggle (grid lists and
      // recursive search both pass state.showHidden)
      placeholder: "Search",
      backgroundColor: ctx.colors().accentBg,
      focusedBackgroundColor: ctx.colors().accentBg,
      textColor: ctx.colors().white,
    });

    wrap.add(
      hoverBtn(id("search-btn"), "search", () => {
        ctx.closeFileMenu();
        ctx.blurTerminal();
        const el = ctx.byId(id("search"));
        if (!el) return;
        const shown = ctx.searchVisible();
        if (shown) {
          // hide through the search module: clear the query and blur the box.
          // Hiding only the node left renderer focus on a hidden Input, which
          // kept filtering the folder with no visible box and no escape.
          ctx.clearSearch();
          ctx.setPointer("default");
          return;
        }
        el.visible = true;
        // the input owns the keyboard while visible — text pointer until then
        ctx.setPointer("text");
        el.focus();
      }),
    );
    wrap.add(input);
    return wrap;
  };

  const makeSortButton = (): SlotElement =>
    hoverBtn(id("sort-btn"), "sort", (ev: MouseEvent) => {
      ctx.closeFileMenu();
      ctx.openContextMenu(ev.x, ev.y, "", ctx.sortEntries());
    });

  const makeToolbarShell = (): ReturnType<typeof Box> =>
    Box(
      {
        id: id("toolbar"),
        width: "100%",
        height: 1,
        flexDirection: "row",
        paddingLeft: 1,
        paddingRight: 1,
        columnGap: 1,
      },
      Box(
        { height: 1, flexGrow: 1, flexBasis: 0, overflow: "hidden", flexDirection: "row", columnGap: 1 },
        makeNavButton("nav-back", "chevron-left", ctx.goBack),
        makeNavButton("nav-fwd", "chevron-right", ctx.goFwd),
        Box({
          id: id("crumbs"),
          flexGrow: 1,
          flexBasis: 0,
          height: 1,
          flexDirection: "row",
          columnGap: 1,
          overflow: "hidden",
          onMouseDown: () => {
            const now = Date.now();
            if (pathEditMode) return;
            ctx.focusPane();
            ctx.closeFileMenu();
            // empty area of the breadcrumb row: repeat within 350ms opens the
            // editor (no crumb id to track — every empty-area click is the
            // same "edit the whole path" target)
            if (now - crumbClickAt < 350) {
              crumbClickAt = 0;
              enterPathEdit();
            } else {
              crumbClickAt = now;
            }
          },
        }),
      ),
      makeSortButton(),
      makeSearch(),
    );

  return {
    makeToolbarShell,
    renderCrumbs,
    refreshNav,
    repaintButtons,
    hoverBtn,
    enterPathEdit,
    exitPathEdit,
    pathEditMode: (): boolean => pathEditMode,
  };
};
