// --- Single-line text prompt overlay: the plugin git-URL entry field. A
// centered floating panel with a title + X close button, one Input, and
// Cancel/OK buttons (mouse-first like every dialog). The X is the shared
// icon-slot close button, so the open drains the icon queue like esc-menu.
// Promise-based: open() resolves to the trimmed input on submit, null on
// cancel/close. A floats-initiated close settles pending as null (like the
// conflict prompt resolving "skip") so no promise dangles. Opening replaces
// pick via the floats modal policy (depth stays 1).
// Widget-extraction seam (see ui-dialogs.ts): all live deps arrive via ctx. ---

import { Box, type CliRenderer, Input, Text } from "@opentui/core";
import type { Theme } from "../config/config";
import { makeFloatPanel } from "./float-panel";
import { openModalScrim } from "./ui-dialogs";
import type { UiStyle } from "../config/config-schema";
import { FLOAT_Z, type Floats } from "./floats";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import { textButton, type SlotElement } from "./ui-slots";
import { applySurface, btnSurface, fit } from "./style";

type PromptCtx = {
  renderer(): CliRenderer;
  byId(id: string): MaybeNode;
  rootAdd(node: unknown): void;
  stripSelectable(): void;
  escHintBtn(id: string, onClose: () => void): SlotElement;
  drainIconQueue(): void | Promise<void>;
  colors(): Theme;
  uiStyle(): UiStyle;
  floats: Floats;
  // mouse pointer shape (OSC 22 via the wiring's tty-guarded setter).
  setPointer(style: PointerStyle): void;
};

const PANEL_W = 62;

export const makePrompt = (ctx: PromptCtx) => {
  let opened = false;
  let resolveFn: ((v: string | null) => void) | null = null;
  // password mode: no Input (OpenTUI can't mask one); the router feeds keys to
  // handleKey, which keeps the secret private and paints bullets instead
  let passwordMode = false;
  let secret = "";

  const paintMask = (): void => {
    try {
      const node = ctx.byId("tfm-prompt-mask");
      if (!node) return;
      node.content = secret ? "•".repeat(secret.length) : "Password";
      node.fg = secret ? ctx.colors().white : ctx.colors().sidebarFgMuted;
    } catch {}
  };

  const readValue = (): string => {
    if (passwordMode) return secret;
    try {
      return String(ctx.byId("tfm-prompt-input")?.value ?? "").trim();
    } catch {
      return "";
    }
  };

  // lifecycle (open flag, scrim removal, pointer restore, deferred focus)
  // lives in the shared panel factory; a floats-initiated close (policy
  // dismissal / replace) settles a pending open as cancel
  type PromptOpen = {
    title: string;
    placeholder?: string;
    okLabel?: string;
    initial?: string;
    password?: boolean;
    resolve: (v: string | null) => void;
  };

  const panel = makeFloatPanel<PromptOpen, void>(
    { floats: ctx.floats, byId: ctx.byId, uiStyle: ctx.uiStyle, colors: ctx.colors, setPointer: ctx.setPointer },
    {
      kind: "prompt",
      id: "tfm-prompt",
      surfaceId: "tfm-prompt-panel",
      blurId: "tfm-prompt-input",
      focusId: () => (passwordMode ? null : "tfm-prompt-input"),
      pointer: "text",
      onClose: () => {
        opened = false;
        passwordMode = false;
        secret = "";
        const r = resolveFn;
        resolveFn = null;
        r?.(null);
      },
      mount: (opts) => {
        opened = true;
        passwordMode = !!opts.password;
        secret = "";
        resolveFn = opts.resolve;
        const c = ctx.colors();
        const okLabel = opts.okLabel ?? "OK";
        const btn = (id: string, label: string, fg: string, onPick: () => void): ReturnType<typeof Box> =>
          textButton({ id, label, fg, onPick, setPointer: ctx.setPointer });
        openModalScrim(
          { rootAdd: ctx.rootAdd, stripSelectable: ctx.stripSelectable, uiStyle: ctx.uiStyle, colors: ctx.colors },
          { id: "tfm-prompt", zIndex: FLOAT_Z.prompt, panelWidth: PANEL_W, onClose: () => cancel() },
          Box(
            { width: "100%", height: 1, flexDirection: "row", alignItems: "center", paddingLeft: 2, paddingRight: 1 },
            Text({
              id: "tfm-prompt-title",
              content: fit(opts.title, PANEL_W - 8),
              fg: c.accent,
            }),
            Box({ flexGrow: 1 }),
            ctx.escHintBtn("tfm-prompt-esc", () => cancel()),
          ),
          Box(
            { width: "100%", paddingLeft: 2, paddingRight: 2, paddingTop: 1 },
            opts.password
              ? Text({ id: "tfm-prompt-mask", content: "Password", fg: c.sidebarFgMuted })
              : Input({
                  id: "tfm-prompt-input",
                  width: PANEL_W - 6,
                  placeholder: opts.placeholder ?? "",
                  backgroundColor: c.accentBg,
                  focusedBackgroundColor: c.accentBg,
                  textColor: c.white,
                  ...(opts.initial ? { value: opts.initial } : {}),
                }),
          ),
          Box({ width: "100%", height: 1 }, Text({ content: "\u00A0", fg: c.sidebarFgMuted })),
          Box(
            { width: "100%", height: 1, flexDirection: "row", columnGap: 2, paddingLeft: 2, paddingRight: 2 },
            btn("tfm-prompt-cancel", "[ Cancel ]", c.white, () => cancel()),
            btn("tfm-prompt-ok", `[ ${okLabel} ]`, c.accent, () => submit()),
          ),
        );
        void ctx.drainIconQueue();
      },
    },
  );

  const close = (): void => {
    panel.close();
  };

  const submit = (): void => {
    const v = readValue();
    // empty submit keeps the prompt open (the caller re-prompts with a
    // validation toast instead of installing nothing)
    if (!v) return;
    const r = resolveFn;
    resolveFn = null;
    r?.(v);
    close();
  };

  const cancel = (): void => {
    const r = resolveFn;
    resolveFn = null;
    r?.(null);
    close();
  };

  const open = (opts: {
    title: string;
    placeholder?: string;
    okLabel?: string;
    initial?: string;
    password?: boolean;
  }): Promise<string | null> =>
    new Promise<string | null>((resolve) => {
      // re-invoking while open replaces (same rule as pick): the stale
      // pending settles as cancel so floats depth never exceeds 1
      if (opened) close();
      panel.open({ ...opts, resolve });
    });

  const handleKey = (ev: {
    name?: string;
    sequence?: unknown;
    ctrl?: boolean;
    control?: boolean;
    meta?: boolean;
  }): boolean => {
    if (ev.name === "escape") cancel();
    else if (ev.name === "return") submit();
    else if (passwordMode) {
      // no Input in password mode — collect the masked secret here
      if (ev.name === "backspace" || ev.name === "delete") {
        secret = secret.slice(0, -1);
        paintMask();
      } else {
        const ctrl = !!ev.ctrl || !!ev.control;
        // a paste arrives as ONE multi-char sequence: accept it when every
        // char is printable (an escape sequence like ← carries ESC/control
        // bytes and is rejected whole). A trailing newline/CRLF from a copied
        // line is stripped, not treated as fatal.
        const seq = (typeof ev.sequence === "string" ? ev.sequence : "").replace(/[\r\n]+$/, "");
        const printable =
          seq.length > 0 &&
          [...seq].every((ch) => {
            const code = ch.codePointAt(0) ?? 0;
            return code >= 0x20 && code !== 0x7f;
          });
        if (printable && !ctrl && !ev.meta) {
          secret += seq;
          paintMask();
        }
      }
    }
    // everything else (typing) reaches the focused Input natively in normal
    // mode — the keymap swallows the event around us either way (same as pick)
    return true;
  };

  // theme-switch repaint while open: panel surface via the factory, then
  // title/input/mask/buttons/esc-hint from the live palette. No rebuild —
  // the pending promise, typed value and focus survive.
  const repaint = (): void => {
    panel.repaint(() => {
      const c = ctx.colors();
      try {
        const title = ctx.byId("tfm-prompt-title");
        if (title) title.fg = c.accent;
      } catch {}
      try {
        const input = ctx.byId("tfm-prompt-input");
        if (input) {
          input.backgroundColor = c.accentBg;
          input.focusedBackgroundColor = c.accentBg;
          input.textColor = c.white;
        }
      } catch {}
      // password mask (empty -> muted placeholder, typed secret -> white)
      paintMask();
      // button labels carry baked fg (no ids on the inner Text) — repaint
      // like conflict/yes-no; the buttons are pointer-only (no baked surface)
      for (const [id, fg] of [
        ["tfm-prompt-cancel", c.white],
        ["tfm-prompt-ok", c.accent],
      ] as const) {
        try {
          const label = ctx.byId(id)?.getChildren?.()?.[0];
          if (label) label.fg = fg;
        } catch {}
      }
      // esc-hint rest surface (its hover paint already reads live colors)
      try {
        const esc = ctx.byId("tfm-prompt-esc");
        if (esc) applySurface(esc, btnSurface(ctx.uiStyle(), c, false, c.sidebarBg));
      } catch {}
    });
  };

  return {
    open,
    close,
    handleKey,
    isOpen: (): boolean => panel.isOpen(),
    repaint,
    // test seam: drive the value without Input events
    setValue: (v: string): void => {
      if (passwordMode) {
        secret = v;
        paintMask();
        return;
      }
      try {
        const input = ctx.byId("tfm-prompt-input");
        if (input) input.value = v;
      } catch {}
    },
  };
};
