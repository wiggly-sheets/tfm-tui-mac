// --- UI style seam: solid vs outline vs outline-partial ---
// Single vocabulary for how every chrome surface is painted. Call sites must
// not hand-roll bg/border ternaries; add new surface roles HERE so the three
// styles stay consistent.
//
// solid: every panel filled.
// outline: chrome panels get a rounded border ring with NO rest-state fills
//   (hover/selected/cut keep fills — tiles/rows/buttons are 1..5 rows tall
//   and a border ring needs 2, yoga reserves the ring via setBorder, which
//   would clip content). Floating layers are border-only too.
// outline-partial: outline everywhere EXCEPT floating layers (menus, cursor
//   popup, dialogs), which paint solid — an opaque island stays readable over
//   a live grid or a transparent terminal bg.
//   - input fields keep their fill in all modes (InputRenderable extends
//     TextareaRenderable and has no border support)
import type { IconMode, Theme, TransparentBgMode, UiStyle } from "../config/config-schema";
import type { MaybeNode, NodeLike } from "../lib/node-like";
import { intToHex, shadeHex } from "../config/color";

export type { UiStyle };

// icon raster transparency: opaque never keeps alpha, transparent always does,
// partial only OUTSIDE floating layers (floatChild = slot lives in a
// menu/dialog, painted over an opaque island). transparent-bg on/force implies
// alpha outside floats too, but float islands stay solid so their rasters keep
// flattening. `on` needs this because outline chrome has no rest fill to flatten
// onto; a theme-bg square would show over the transparent terminal.
export const iconTransparent = (mode: IconMode, floatChild: boolean, transparentBg?: TransparentBgMode): boolean =>
  mode === "transparent" ||
  (mode === "transparent-partial" && !floatChild) ||
  (transparentBg !== undefined && transparentBg !== "off" && !floatChild);

// scale a #rrggbb color toward black by f (1 = unchanged, unparseable input
// unchanged): the icon-raster dimming math, living with the other color
// vocabulary instead of inside the slot factory that consumes it
export const dimHex = (hex: string, f: number): string => {
  if (f === 1) return hex;
  const m = hex.match(/^#([0-9a-fA-F]{6})$/);
  if (!m?.[1]) return hex;
  const n = parseInt(m[1], 16);
  const r = Math.round(((n >> 16) & 255) * f);
  const g = Math.round(((n >> 8) & 255) * f);
  const b = Math.round((n & 255) * f);
  return intToHex((r << 16) | (g << 8) | b);
};

// outline-partial shares every BACKGROUND-chrome decision with outline —
// only floating layers differ (floatSurface below). Branch background-chrome
// choices on this, never on === "outline" directly, so a fourth style can't
// silently fall through to solid fills.
const isOutlineVariant = (style: UiStyle): boolean => style !== "solid";

// inner width available to children of the sidebar panel: outline variants'
// border ring reserves one cell per side (yoga setBorder)
export const sideInnerWidth = (style: UiStyle, sw: number): number => (isOutlineVariant(style) ? sw - 2 : sw);

// list-row width slack beyond the sizing columns: outline variants dedicate
// cells to the panel border rings, so they get a wider budget
export const sidePadDelta = (style: UiStyle): number => (isOutlineVariant(style) ? 6 : 3);

type SurfaceState = "rest" | "hover" | "selected" | "cut" | "inactive";

type SurfaceOpts = {
  backgroundColor?: string;
  border?: boolean;
  borderStyle?: "rounded";
  borderColor?: string;
};

// chrome panels: sidebar / main region / preview. Floating layers have their
// own role below (floatSurface) — they are NOT chrome. transparent-bg force
// clears the fill in every style (the terminal bg shows through); hover states
// live on tiles/rows, never on chrome, so nothing else is needed here.
export const chromeSurface = (style: UiStyle, c: Theme, bg: string, transparentBg?: TransparentBgMode): SurfaceOpts =>
  transparentBg === "force"
    ? {}
    : isOutlineVariant(style)
      ? { border: true, borderStyle: "rounded", borderColor: c.border }
      : { backgroundColor: bg };

// floating layers (menus, cursor popup, dialogs): an opaque island over the
// desktop in every style EXCEPT pure outline, where they stay border-only
// (frozen outline behavior — see outline-partial for the readable variant)
export const floatSurface = (style: UiStyle, c: Theme, bg: string): SurfaceOpts =>
  style === "outline" ? { border: true, borderStyle: "rounded", borderColor: c.border } : { backgroundColor: bg };

// dual-pane focus cue: NONE. A tinted inactive pane (sidebarBg) painted over
// the main bg while that pane's tiles/empty states paint the main bg produced a
// patchwork in solid mode; focus is shown by the selection and the divider.

// grid tiles: rest goes bare in outline variants, interaction states keep fills
// grid tiles: rest (+cut, which paints the same fill) goes bare in outline
// variants AND under transparent-bg force; interaction states keep fills
const luminance = (hex: string): number => {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return (r * 299 + g * 587 + b * 114) / 1000;
};

export const tileSurface = (
  style: UiStyle,
  c: Theme,
  state: SurfaceState,
  transparentBg?: TransparentBgMode,
): SurfaceOpts => {
  if (transparentBg === "force" && (state === "rest" || state === "cut" || state === "inactive")) return {};
  if (isOutlineVariant(style) && (state === "rest" || state === "inactive")) return {};
  const up = luminance(c.bg) > 128 ? -1 : 1;
  const dimBg = shadeHex(c.bg, up * 0.07);
  switch (state) {
    case "rest":
      return { backgroundColor: c.bg };
    case "inactive":
      return { backgroundColor: dimBg };
    case "hover":
      return { backgroundColor: c.hoverBg };
    case "selected":
      return { backgroundColor: c.accentBg };
    case "cut":
      return { backgroundColor: c.bg };
  }
};

// one-row list rows (places sidebar): can never carry a border, so only the
// rest fill disappears
export const rowSurface = (
  style: UiStyle,
  c: Theme,
  state: SurfaceState,
  transparentBg?: TransparentBgMode,
): SurfaceOpts => {
  if (transparentBg === "force" && (state === "rest" || state === "cut" || state === "inactive")) return {};
  if (isOutlineVariant(style) && (state === "rest" || state === "inactive")) return {};
  const up = luminance(c.sidebarBg) > 128 ? -1 : 1;
  const dimBg = shadeHex(c.sidebarBg, up * 0.07);
  switch (state) {
    case "rest":
      return { backgroundColor: c.sidebarBg };
    case "inactive":
      return { backgroundColor: dimBg };
    case "hover":
      return { backgroundColor: c.hoverBg };
    case "selected":
      return { backgroundColor: c.accentBg };
    case "cut":
      return { backgroundColor: c.sidebarBg };
  }
};

// 1-row buttons / crumbs. restBg = the fill that matches the surrounding
// panel (canvas bg for toolbar, sidebarBg inside dialogs); outline clears it.
// transparent-bg force clears it too — over a solid float panel the panel fill
// shows through, over chrome the terminal does.
export const btnSurface = (
  style: UiStyle,
  c: Theme,
  hovered: boolean,
  restBg?: string,
  transparentBg?: TransparentBgMode,
): SurfaceOpts => {
  if ((isOutlineVariant(style) || transparentBg === "force") && !hovered) return {};
  return { backgroundColor: hovered ? c.hoverBg : (restBg ?? c.bg) };
};

// The surface a raster slot flattens onto. Flattening is what makes an icon
// raster's own square disappear; when the target disagrees with the surface the
// icon is actually drawn over, the square is visible — that was the props/notify
// "icon bg" bug. So the ROLE is part of the call, not an afterthought:
//
// "chrome" (default): panels/tiles/toolbar. Outline variants paint NO rest fill
//   for chrome, so the rest raster must flatten onto the canvas bg.
// "float": a slot inside a floating layer — menus, dialogs, toasts. Floats are
//   filled in solid AND outline-partial (floatSurface), and the toast island is
//   filled in every style, so the float's own fill is the target in every style.
//   Passing the chrome role here punches a canvas-colored square into the
//   dialog (visible over the float fill, most obviously in outline-partial).
//   Under pure outline a float is a border ring over the dimmed desktop: nothing
//   matches, and the float fill is what every float row (menu/settings) bakes.
// Ignored when [ui] icons is "transparent" (raster keeps alpha, key drops bg) —
// kept in IconState for call-site compat.
export type SlotFillRole = "chrome" | "float";
export const slotBg = (style: UiStyle, c: Theme, panelBg: string, role: SlotFillRole = "chrome"): string =>
  role === "float" || !isOutlineVariant(style) ? panelBg : c.bg;

// single-row text helpers. Every chrome surface that needs a rule or a cut
// line used to hand-roll the math, and the copies disagreed at the edges
// (a negative repeat count throws; a missing ellipsis cell overflows the row).

// truncate to `width` cells with an ellipsis INSIDE the budget, passing the
// text through untouched when it already fits. Dominant helper across tiles,
// info rows and toasts — migrate call sites here rather than re-deriving it.
export const fit = (text: string, width: number): string =>
  text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;

// a panel's divider rule: `width - 2` cells, so the rule stops one cell short
// of each edge. Clamps (never throws) on a panel too narrow to hold a rule.
export const dividerRow = (char: string, width: number): string => char.repeat(Math.max(0, width - 2));

// buttons/hover targets that live INSIDE an always-filled floating island (the
// toast stack keeps its accentBg fill in EVERY style — there is no border-ring
// mode to clear it for). btnSurface can't express this: its outline branch
// deliberately clears the rest fill for chrome, which would be wrong here.
export const islandSurface = (c: Theme, hovered: boolean, islandBg: string): SurfaceOpts => ({
  backgroundColor: hovered ? c.hoverBg : islandBg,
});

// post-mutation of real renderables (findDescendantById results). "transparent"
// clears a fill — parseColor maps it to alpha-0, which emits terminal-default
// bg for that cell.
export const applySurface = (node: MaybeNode, opts: SurfaceOpts): void => {
  // the id lookups that feed this hand back MaybeNode; a miss is a no-op

  if (!node) return;
  try {
    node.backgroundColor = opts.backgroundColor ?? "transparent";
  } catch {}
  try {
    node.border = !!opts.border;
  } catch {}
  if (opts.borderStyle) {
    try {
      node.borderStyle = opts.borderStyle;
    } catch {}
  }
  if (opts.borderColor) {
    try {
      node.borderColor = opts.borderColor;
    } catch {}
  }
};

// Theme-switch repaint for an esc-hint (ui-slots escHintBtn): the
// wrapper's rest surface plus its icon slot's rest state, recomputed from
// the live palette exactly as mount baked them (btnSurface rest over
// sidebarBg; icon states [muted-on-sidebarBg rest, white-on-hoverBg]). Raster
// images re-drain through the slot's statesFactory on a theme reset; this
// covers the wrapper, the glyph fallback fg, and rest visibility now
// (buttons back to rest, like the conflict repaint). A missing node is a
// no-op.
//
// opts.chrome selects the terminal header's surface semantics instead of
// the float one: solid paints sidebarBg, outline variants and
// transparent-bg force paint nothing (the terminal shows through) — the
// same rule syncTerminalTheme applies to tfm-esc-term. Float callers pass
// no opts and keep the legacy btnSurface repaint (no transparentForce),
// the prompt precedent.
export type RepaintEscHintOpts = {
  chrome?: boolean;
  transparentForce?: boolean;
};

export const repaintEscHint = (
  byId: (id: string) => MaybeNode,
  uiStyle: UiStyle | (() => UiStyle),
  c: Theme,
  id: string,
  opts?: RepaintEscHintOpts,
): void => {
  try {
    const esc = byId(id);
    if (!esc) return;
    const style = typeof uiStyle === "function" ? uiStyle() : uiStyle;
    applySurface(
      esc,
      opts?.chrome
        ? style === "solid" && !opts.transparentForce
          ? { backgroundColor: c.sidebarBg }
          : {}
        : btnSurface(style, c, false, c.sidebarBg, opts?.transparentForce ? "force" : undefined),
    );
    const descendants: NodeLike[] = [];
    const walk = (node: MaybeNode, depth: number): void => {
      if (!node || depth > 3) return;
      let kids: NodeLike[] = [];
      try {
        kids = node.getChildren?.() ?? [];
      } catch {
        return;
      }
      for (const kid of kids) {
        descendants.push(kid);
        walk(kid, depth + 1);
      }
    };
    walk(esc, 0);
    const stateImgs = descendants.filter((k) => typeof k.id === "string" && /-s\d+$/.test(k.id));
    for (const kid of descendants) {
      try {
        if (typeof kid.id === "string" && kid.id.endsWith("-g")) {
          kid.fg = c.sidebarFgMuted;
          kid.visible = stateImgs.length === 0;
        } else if (typeof kid.id === "string" && /-s\d+$/.test(kid.id)) {
          kid.visible = kid.id.endsWith("-s0");
        }
      } catch {}
    }
  } catch {}
};
