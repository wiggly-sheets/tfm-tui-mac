// --- Shared floating-panel lifecycle: the ONE owner of the open/close
// bookkeeping every modal used to re-implement (open flag, scrim removal,
// pointer restore, deferred focus, re-invoke-while-open, repaint guard).
// Policy (which layer wins, who is dismissed) stays in ./floats; the renderer
// skeleton (`makeModalScrim`) stays in ./ui-dialogs. A widget supplies only
// what is genuinely its own: how to build the panel body and what extra state
// to reset when the layer goes away.
//
// Lives outside floats.ts on purpose: floats.ts is a pure policy module with
// no renderer imports, and this file paints (surface repaint) and mounts.

import { applySurface, floatSurface } from "./style";
import type { Theme } from "../config/config";
import type { UiStyle } from "../config/config-schema";
import type { Floats, FloatKind, FloatOpenOpts } from "./floats";
import type { MaybeNode } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";

export type FloatPanelDeps = {
  floats: Floats;
  byId(id: string): MaybeNode;
  uiStyle(): UiStyle;
  colors(): Theme;
  /** pointer shape sink (OSC 22) */
  setPointer(style: PointerStyle): void;
};

export type FloatPanelOpts<P, T> = {
  kind: FloatKind;
  /** scrim id: removing it tears the whole panel (and only it) down */
  id: string;
  /** node that carries the float surface during repaint (defaults to `${id}-panel`) */
  surfaceId?: string;
  /** build + mount the panel body; runs inside open(), after floats registration — a throw rolls the registration back (rawClose) and rethrows */
  mount(payload: P): T;
  /** extra teardown — settle a pending promise, bump a generation, clear state */
  onClose?(): void;
  /** node to focus 10ms after mount (evaluated post-mount; null = none) */
  focusId?(): string | null;
  /** node to blur before removal (text inputs only) */
  blurId?: string;
  /** pointer shape to request on open (text prompts) */
  pointer?: PointerStyle;
  /** re-invoking while open: "replace" (default) closes first, "ignore" keeps the panel */
  reopens?: "replace" | "ignore";
};

export type FloatPanel<P, T> = {
  open(payload: P, openOpts?: FloatOpenOpts): T | undefined;
  close(): void;
  isOpen(): boolean;
  /** theme-switch repaint: panel surface first, then the caller's own bits */
  repaint(extra?: () => void): void;
};

export const makeFloatPanel = <P = void, T = unknown>(
  deps: FloatPanelDeps,
  opts: FloatPanelOpts<P, T>,
): FloatPanel<P, T> => {
  let opened = false;
  let mounted: T | undefined;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;

  // raw teardown — registered with floats at open time. floats may run it on
  // policy dismissal (a modal opening above), so it must never call back in.
  const rawClose = (): void => {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    opened = false;
    mounted = undefined;
    if (opts.blurId) {
      try {
        deps.byId(opts.blurId)?.blur?.();
      } catch {}
    }
    const scrim = deps.byId(opts.id);
    scrim?.parent?.remove(scrim);
    // hovered rows/buttons have no mouse-out (their nodes are gone) — restore
    deps.setPointer("default");
    opts.onClose?.();
  };

  const close = (): void => {
    deps.floats.close(opts.kind);
  };

  const open = (payload: P, openOpts?: FloatOpenOpts): T | undefined => {
    // a second open must not stack scrims: floats holds ONE entry per kind
    if (opened) {
      if (opts.reopens === "ignore") return mounted;
      close();
    }
    deps.floats.open(opts.kind, rawClose, openOpts);
    opened = true;
    if (opts.pointer) deps.setPointer(opts.pointer);
    try {
      mounted = opts.mount(payload);
    } catch (err) {
      // Mount failed after registration (native allocation is a documented
      // failure mode): roll the layer back through floats -> rawClose
      // (scrim removal, pointer restore, onClose settles) so no invisible
      // modal stays registered, reset local state, then rethrow.
      try {
        close();
      } catch {
        // a throwing teardown must not mask the mount error; the reset
        // below (and rawClose's own, which runs before onClose) covers it
      }
      opened = false;
      mounted = undefined;
      if (focusTimer !== null) {
        clearTimeout(focusTimer);
        focusTimer = null;
      }
      throw err;
    }
    const focusId = opts.focusId?.() ?? null;
    if (focusId) {
      // focus after mount: focusing a pre-mount node is a silent no-op, and
      // the timer dies with the panel (hidden inputs keep renderer focus)
      focusTimer = setTimeout(() => {
        focusTimer = null;
        try {
          deps.byId(focusId)?.focus?.();
        } catch {}
      }, 10);
    }
    return mounted;
  };

  const repaint = (extra?: () => void): void => {
    if (!opened) return;
    try {
      const panel = deps.byId(opts.surfaceId ?? `${opts.id}-panel`);
      if (panel) applySurface(panel, floatSurface(deps.uiStyle(), deps.colors(), deps.colors().sidebarBg));
    } catch {}
    try {
      extra?.();
    } catch {}
  };

  return { open, close, isOpen: () => opened, repaint };
};
