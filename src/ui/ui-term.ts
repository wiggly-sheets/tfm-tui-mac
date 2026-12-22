import { Box, type CliRenderer, EmbeddedTerminalRenderable, type MouseEvent, Text } from "@opentui/core";
import path from "node:path";
import { destroyChildren } from "../lib/uiutil";
import { fsErrText } from "../fs/fsutil";
import { applySurface, repaintEscHint, type UiStyle } from "./style";
import {
  hexToRgb16,
  pasteDroppedPaths,
  promptClickArrows,
  ptyScreenState,
  shellQuotePaths,
  terminalProbeReply,
  type PtyScreenState,
  type TermDropSink,
} from "../lib/vt-sequence";
import { gridDrag } from "../input/grid-input";
import type { Theme } from "../config/config";
import type { NotifyLevel } from "../lib/notify-level";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import { hoverEvents, type SlotElement } from "./ui-slots";

// --- Embedded terminal pane ("Open Terminal Here") ---
// OpenTUI's EmbeddedTerminalRenderable draws the VT stream; the PTY belongs to
// Bun.spawn({ terminal }). Keys route to the shell while focused; clicking the
// grid or sidebar hands focus back to tfm. Theme + renderer arrive via ctx;
// ids (tfm-term-host / tfm-term-header / tfm-term) stay byte-identical for
// ./ui-boot-layout's host box and rethemeChrome. The host box is also the
// internal-drop target: ctrl+dragging files here pastes shell-quoted paths
// into the PTY (the VT never registers a "drop" mouse listener, so the event
// bubbles up to the host).

// The PTY child shape the pane actually consumes (a structural subset of
// Bun.spawn's terminal child: write/resize/close, kill, exited). Extracted so
// the spawnPty seam below can be faked in tests without forking a shell.
export type TermChild = {
  readonly terminal?: {
    write(data: Uint8Array): void;
    resize(cols: number, rows: number): void;
    close(): void;
  };
  kill(): void;
  exited: Promise<unknown>;
};

export type TermSpawnOpts = {
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  cols: number;
  rows: number;
  // every PTY chunk: probe replies + DECSET sniffing + the VT write all run
  // through this one callback in the widget
  onData(data: Uint8Array): void;
};

type TermCtx = {
  renderer: CliRenderer;
  byId(id: string): MaybeNode;
  uiStyle(): UiStyle;
  colors(): Theme;
  sw(): number;
  termH(): number; // live [ui] terminal-height (rows of VT, +1 for the header)
  // `chrome` opts the hint's raster out of the float flatten target (this is
  // the one non-floating esc hint: the pane header, not a dialog)
  escHintBtn(id: string, onClose: () => void, opts?: { chrome?: boolean }): SlotElement;
  stripSelectable(): void;
  drainIconQueue(): void;
  notify(message: string, title?: string, level?: NotifyLevel): void;
  renderAll(): void;
  cwd(): string;
  virtualCwd(): boolean;
  home: string;
  finishDrag(): void; // ends an internal drag (finishDragState)
  dlog(msg: string): void;
  // injectable PTY spawn (default = Bun.spawn). Tests open the pane headlessly
  // through this seam instead of forking a real shell.
  spawnPty?(o: TermSpawnOpts): TermChild;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
  // transparent-bg force: the VT's default-bg cells compose as the terminal
  // default instead of the theme bg.
  transparentForce(): boolean;
};

// Theme's 16 ANSI slots as const keys — the OSC 4 palette maps over them
// with full type checking instead of a computed `any` index
const ANSI_KEYS = [
  "ansi0",
  "ansi1",
  "ansi2",
  "ansi3",
  "ansi4",
  "ansi5",
  "ansi6",
  "ansi7",
  "ansi8",
  "ansi9",
  "ansi10",
  "ansi11",
  "ansi12",
  "ansi13",
  "ansi14",
  "ansi15",
] as const;

// Re-export VT protocol helpers for existing importers (compat).
export {
  hexToRgb16,
  terminalProbeReply,
  xtShiftEscapeFrame,
  kittyDeleteAllImages,
  shellQuotePaths,
  pasteDroppedPaths,
  ptyScreenState,
  promptClickArrows,
} from "../lib/vt-sequence";
export type { PtyScreenState, TermDropSink } from "../lib/vt-sequence";

export const makeTerminal = (ctx: TermCtx) => {
  let term: EmbeddedTerminalRenderable | null = null;
  let termChild: TermChild | null = null;
  let termFocused = false;
  let headerHot = false; // drag-hover cue latched — avoids redundant repaints
  let ptyScreen: PtyScreenState = { mouse: false, alt: false };
  let ptyScanTail = ""; // DECSET sequences can split across PTY chunks
  let downCell: { x: number; y: number } | null = null; // click vs drag for the prompt bridge

  // PTY spawn seam — default is the real Bun.spawn PTY; tests inject a fake
  // child so the open path can be driven without a shell process.
  const spawnPty =
    ctx.spawnPty ??
    ((o: TermSpawnOpts): TermChild =>
      Bun.spawn(o.argv, {
        cwd: o.cwd,
        env: o.env,
        terminal: {
          cols: o.cols,
          rows: o.rows,
          data(_pty, data) {
            o.onData(data);
          },
        },
      }));

  // the flag can lag reality (click-refocus inside the pane bypasses our focus()
  // call) — ask the renderer who owns the keyboard before acting on keys
  const termHasFocus = (): boolean => !!term && ctx.renderer.currentFocusedRenderable === term;

  // drop-target cue: light the header while an internal drag hovers the pane
  // (rest fill follows the ui-style seam — none in outline mode — and under
  // transparent-bg force the rest fill is the terminal bg itself)
  const paintHeaderCue = (hot: boolean): void => {
    if (hot === headerHot) return;
    headerHot = hot;
    const header = ctx.byId("tfm-term-header");
    if (!header) return;
    try {
      const colors = ctx.colors();
      applySurface(
        header,
        hot
          ? { backgroundColor: colors.hoverBg }
          : ctx.uiStyle() === "solid" && !ctx.transparentForce()
            ? { backgroundColor: colors.sidebarBg }
            : {},
      );
    } catch {}
  };

  // release over the pane: paste the drag payload as quoted paths into the
  // shell. Payload is read from the shared gridDrag singleton BEFORE cleanup
  // (finishDragState nulls it), same order as the place/tab drop handlers.
  // Shared with the kitty self-drop path (plain drag onto the pane pastes
  // through pastePaths below) — one sink so the two cannot drift.
  const termDropSink = (): TermDropSink => {
    const pty = termChild?.terminal ?? null;
    return {
      ptyWrite: (s) => {
        try {
          pty?.write(new TextEncoder().encode(s));
        } catch {}
      },
      focusTerm: () => {
        try {
          term?.focus();
          termFocused = true;
        } catch {}
      },
      finishDrag: ctx.finishDrag,
      paintCue: paintHeaderCue,
      log: (m) => ctx.dlog(m),
    };
  };

  const handleTermDrop = (): void => {
    const keys = gridDrag.keys;
    const pty = termChild?.terminal ?? null;
    pasteDroppedPaths(pty ? (keys?.map((k) => k.path) ?? null) : null, termDropSink());
  };

  // prompt-click bridge: fish/bash don't use mouse reporting, so a left click
  // at the prompt reaches no one. Translate same-row clicks into char-movement
  // arrows (what kitty's OSC 133 click_events does for fish). Skipped while a
  // mouse-aware program owns the input — those get real mouse bytes from the VT.
  const bridgePromptClick = (ev: MouseEvent): void => {
    if (!term || !termChild || ev.button !== 0) return;
    if (ptyScreen.mouse || ptyScreen.alt) return;
    const screen = term.screen();
    if (!screen.cursor.visible) return;
    const clickX = ev.x - term.screenX;
    const clickRow = ev.y - term.screenY;
    const bytes = promptClickArrows(
      screen.cursor.x,
      screen.cursor.y,
      clickX,
      clickRow,
      screen.lines[screen.cursor.y] ?? "",
    );
    if (!bytes) return;
    try {
      termChild?.terminal?.write(new TextEncoder().encode(bytes));
    } catch {}
  };

  const blurTerminal = (): void => {
    if (!termFocused) return;
    try {
      term?.blur();
    } catch {}
    termFocused = false;
  };

  // make the embedded terminal match the tfm theme: OSC 4 sets the 16-color
  // palette (so ls/vim/prompts stop floating on stock xterm hues) and
  // OSC 10/11/12 set the default fg/bg/cursor. Also the live transparent-bg
  // force switch: applyConfig calls this on every theme/transparent flip
  // (both ride themeSig), so the open pane flips without close/reopen.
  const syncTerminalTheme = (): void => {
    const force = ctx.transparentForce();
    if (term) {
      try {
        term.transparentBackground = force;
      } catch {}
    }
    const header = ctx.byId("tfm-term-header");
    if (header) {
      try {
        const colors = ctx.colors();
        applySurface(header, ctx.uiStyle() === "solid" && !force ? { backgroundColor: colors.sidebarBg } : {});
      } catch {}
    }
    // the X is a separate node from the header with its own fill — a live
    // flip that skips it strands one opaque cell in the transparent bar.
    // repaintEscHint also repaints the icon slot: in glyph/no-raster mode
    // the drain never runs, so the glyph fg baked at mount would strand
    // the old palette (chrome surface semantics + transparent force).
    try {
      repaintEscHint(ctx.byId, ctx.uiStyle, ctx.colors(), "tfm-esc-term", {
        chrome: true,
        transparentForce: force,
      });
    } catch {}
    const title = ctx.byId("tfm-term-title");
    if (title) {
      try {
        title.fg = ctx.colors().sidebarFgMuted;
      } catch {}
    }
    if (!term) return;
    const colors = ctx.colors();
    try {
      const enc = new TextEncoder();
      const spec = (hex: string) => `rgb:${hexToRgb16(hex)}`;
      const osc4 = ANSI_KEYS.map((k, i) => `${i};${spec(colors[k])}`).join(";");
      term.write(
        new Uint8Array([
          ...enc.encode(`\x1b]4;${osc4}\x1b\\`),
          ...enc.encode(`\x1b]10;${spec(colors.white)}\x1b\\`),
          ...enc.encode(`\x1b]11;${spec(colors.bg)}\x1b\\`),
          ...enc.encode(`\x1b]12;${spec(colors.accent)}\x1b\\`),
        ]),
      );
    } catch {}
  };

  // live-resize for the [ui] terminal-height stepper: applyConfig is
  // RENDER_EXEMPT for it (no renderAll), so the open pane must resize
  // itself. Only the VT node resizes here — the host box belongs to the
  // hover drawer (it clips it while auto-hidden), which already sizes the
  // host from live config on refresh. The layout change flows into
  // onTerminalResize, which resizes the PTY. No-op while closed.
  const syncTerminalHeight = (): void => {
    let node: MaybeNode = term;
    if (!node) {
      try {
        node = ctx.byId("tfm-term");
      } catch {
        node = null;
      }
    }
    if (!node) return;
    const h = ctx.termH();
    try {
      node.height = h;
    } catch {}
  };

  const closeTerminalPane = (): void => {
    try {
      term?.blur();
    } catch {}
    // the host's out never fires (its nodes are destroyed below) — restore
    // here or a keyboard-close while hovering sticks the pointer
    ctx.setPointer("default");
    try {
      termChild?.kill();
    } catch {}
    try {
      termChild?.terminal?.close();
    } catch {}
    termChild = null;
    try {
      term?.destroy();
    } catch {}
    term = null;
    termFocused = false;
    headerHot = false;
    ptyScreen = { mouse: false, alt: false };
    ptyScanTail = "";
    // stale probe-tail bytes from the dead shell would corrupt the first
    // DA/DSR reply of the next session
    termProbeTail = "";
    downCell = null;
    const host = ctx.byId("tfm-term-host");
    if (host) {
      // destroy (not detach): the header/hero nodes own TextBuffers, and a
      // close/open cycle per dir visit would otherwise leak one pane's worth
      destroyChildren(host);
      host.height = 0;
      // the pane is gone — the host must stop acting as a drop target
      try {
        host.onMouseMove = undefined;
      } catch {}
      try {
        host.onMouseOut = undefined;
      } catch {}
      try {
        host.onMouseDrop = undefined;
      } catch {}
    }
    ctx.renderAll();
  };

  const termProbeEnc = new TextEncoder();
  let termProbeTail = "";
  const answerTerminalProbes = (data: Uint8Array): void => {
    try {
      const pty = termChild?.terminal;
      if (!pty) return;
      const buf = termProbeTail + new TextDecoder().decode(data);
      const { resp, tail } = terminalProbeReply(buf);
      if (resp) pty.write(termProbeEnc.encode(resp));
      termProbeTail = tail;
    } catch {}
  };

  // every PTY chunk in one place (probe replies, DECSET sniffing, VT write) so
  // the spawnPty seam above only has to forward bytes
  const handlePtyData = (data: Uint8Array): void => {
    answerTerminalProbes(data);
    // sniff mouse-mode/alt-screen DECSETs (split-safe) for the bridge
    const scan = ptyScreenState(ptyScanTail + new TextDecoder().decode(data), ptyScreen);
    ptyScreen = scan.state;
    ptyScanTail = scan.tail;
    try {
      term?.write(data);
    } catch {}
  };

  const openTerminalHere = (dir?: string): void => {
    // NOT gated on renderer.resolution: that is only ever set from the
    // terminal's reply to OpenTUI's pixel-size query, and the Linux console,
    // tmux and dumb frontends never answer it — the old `!resolution` guard
    // made this a silent no-op there (tty.cast only highlights the menu row,
    // no `terminal ·` header ever paints). The pane is pure text; the mounted
    // host node is the real post-boot readiness signal (findDescendantById
    // resolves post-mount only).
    if (term) {
      try {
        term.focus();
      } catch {}
      termFocused = true;
      return;
    }
    const host = ctx.byId("tfm-term-host");
    if (!host) return;
    // the host box is the pane's drop target: the shared hover wiring gives the
    // drag-hover cue, drop pastes the payload into the PTY (see handleTermDrop).
    // The host handlers are assigned imperatively (it's a pre-built node, not a
    // factory), so the pair is spread from the one implementation.
    const hostHover = hoverEvents((on) => {
      if (!on) {
        paintHeaderCue(false);
        ctx.setPointer(gridDrag.active ? "grabbing" : "default");
        return;
      }
      // a drag owns the pointer — same rule as the sidebar rows
      if (gridDrag.active) paintHeaderCue(true);
      else ctx.setPointer("pointer");
    });
    host.onMouseMove = hostHover.onMouseMove;
    host.onMouseOut = hostHover.onMouseOut;
    host.onMouseDrop = handleTermDrop;
    const colors = ctx.colors();
    const cwd = dir ?? (ctx.virtualCwd() ? ctx.home : ctx.cwd());
    const termH = ctx.termH(); // live [ui] terminal-height — sizes this new pane
    host.height = termH + 1;
    const header = Box(
      {
        id: "tfm-term-header",
        width: "100%",
        height: 1,
        flexDirection: "row",
        paddingLeft: 1,
        // same condition as rethemeChrome's tfm-term-header repaint: solid
        // without transparent-bg force keeps the fill, otherwise bare
        ...(ctx.uiStyle() === "solid" && !ctx.transparentForce() ? { backgroundColor: colors.sidebarBg } : {}),
      },
      Text({ id: "tfm-term-title", content: ` terminal · ${cwd}`, fg: colors.sidebarFgMuted }),
      Box({ flexGrow: 1 }),
      ctx.escHintBtn("tfm-esc-term", closeTerminalPane, { chrome: true }),
    );
    term = new EmbeddedTerminalRenderable(ctx.renderer, {
      id: "tfm-term",
      width: "100%",
      height: termH,
      cols: Math.max(20, ctx.renderer.terminalWidth - ctx.sw()),
      rows: termH,
      maxScrollback: 20_000,
      // the pane opts into the terminal showing through only under
      // transparent-bg force (`on` keeps panels painted, so the VT stays
      // opaque there) — default-bg cells compose as terminal-default.
      transparentBackground: ctx.transparentForce(),
      onData: (data: Uint8Array) => {
        // the only PTY write without a guard — a keystroke landing between
        // shell death and the exited callback nulling termChild threw
        // inside the renderer callback (uncaughtException → exit(1))
        try {
          termChild?.terminal?.write(data);
        } catch {}
      },
      onTerminalResize: (cols: number, rows: number) => {
        try {
          termChild?.terminal?.resize(cols, rows);
        } catch {}
      },
      // the bridge tracks press→release movement itself (a plain click still
      // reports isDragging on up — Selection defaults it to true)
      onMouseDown: (ev: MouseEvent) => {
        downCell = { x: ev.x, y: ev.y };
      },
      onMouseUp: (ev: MouseEvent) => {
        const wasClick = !!downCell && downCell.x === ev.x && downCell.y === ev.y;
        downCell = null;
        if (wasClick) bridgePromptClick(ev);
      },
    });
    host.add(header);
    host.add(term);
    ctx.stripSelectable();
    // macOS login shell is zsh ($SHELL usually set — this is the unset fallback)
    const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
    try {
      termChild = spawnPty({
        argv: [shell],
        cwd,
        env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
        cols: Math.max(20, ctx.renderer.terminalWidth - ctx.sw()),
        rows: termH,
        onData: handlePtyData,
      });
    } catch (err) {
      ctx.notify(`terminal failed (${fsErrText(err)})`, "terminal", "error");
      closeTerminalPane();
      return;
    }
    const child = termChild;
    if (child) {
      child.exited
        .then(() => {
          // a reopened pane owns a NEW child: a stale exit must not close it
          if (termChild === child) closeTerminalPane();
        })
        .catch(() => {});
    }
    syncTerminalTheme();
    void ctx.drainIconQueue();
    ctx.renderAll();
    setTimeout(() => {
      try {
        term?.focus();
        termFocused = true;
      } catch {}
      // early prompt bytes can compose before first layout — force a full redraw
      try {
        term?.invalidate();
      } catch {}
    }, 30);
  };

  return {
    openTerminalHere,
    closeTerminalPane,
    // kitty self-drop landing (plain drag onto the pane): paste quoted paths
    // through the same sink as the internal ctrl+drag mouse drop above.
    // A closed pane answers false so the sender rejects instead of accepting
    // into nothing.
    pastePaths: (paths: string[]): boolean => pasteDroppedPaths(termChild?.terminal ? paths : null, termDropSink()),
    // self-drop hover cue: latched through paintHeaderCue, so repeated hover
    // frames are no-ops and mouse hover shares the same state
    setDropCue: paintHeaderCue,
    // re-sync the PTY to the VT node's current cell size. Called from the
    // resize path (after renderAll): onTerminalResize only fires when the VT
    // node actually resizes, so a terminal resize that lands while the host
    // box is clipped/unchanged would otherwise leave the PTY on stale
    // cols/rows. Reads the live node size (no config, no guess) and is a
    // no-op while the pane is closed.
    sync: () => {
      if (!term || !termChild?.terminal) return;
      try {
        const s = term.screen();
        if (s.columns > 0 && s.rows > 0) termChild.terminal.resize(s.columns, s.rows);
      } catch {}
    },
    // run a file in the embedded shell: open the pane at the file's dir (or
    // focus it when already open — the path is absolute so the shell's cwd
    // doesn't matter) and feed the quoted path + newline, i.e. exactly what
    // the user would type. Absolute quoting keeps spaces/quotes safe.
    execInTerminal: (targetPath: string): void => {
      openTerminalHere(path.dirname(targetPath));
      const pty = termChild?.terminal;
      if (!pty) return;
      try {
        pty.write(new TextEncoder().encode(`${shellQuotePaths([targetPath])}\n`));
      } catch {}
      try {
        term?.focus();
        termFocused = true;
      } catch {}
    },
    syncTerminalHeight,
    syncTerminalTheme,
    termHasFocus,
    blurTerminal,
    isOpen: () => term !== null,
    ownsKeyboard: () => termFocused || termHasFocus(),
  };
};
