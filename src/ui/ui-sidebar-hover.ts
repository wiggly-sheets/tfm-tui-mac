// --- Sidebar row hover nudge: hovering ANY sidebar row (places, pins,
// devices, network — every row makeRow builds) nudges its icon one cell in
// the configured direction, exactly like the tile hover lift. Paint (row bg,
// icon raster, label fg) stays owned by normalizePlaces — this module owns
// ONLY the lift translate, so with the feature off the code path is a no-op
// and today's instant snap is untouched. Thin adapter over the shared lift
// engine (ui-grid-anim). ---

import { makeHoverLift } from "./ui-grid-anim";
import type { SidebarHoverOpts } from "../config/config-schema";
import type { MaybeNode } from "../lib/node-like";

export type { SidebarHoverOpts };

export type SidebarRowRef = {
  rowId: string;
  iconSlotId: string;
  labelId: string;
  selected: boolean;
};

type SidebarHoverCtx = {
  byId(id: string): MaybeNode;
  rowRefs(): Map<string, SidebarRowRef>;
  hoverOpts(): SidebarHoverOpts;
};

export const makeSidebarHover = (ctx: SidebarHoverCtx) => {
  const lift = makeHoverLift<SidebarRowRef>({
    byId: ctx.byId,
    refs: () => ctx.rowRefs(),
    opts: () => {
      const o = ctx.hoverOpts();
      return { enabled: o.enabled, direction: o.direction, includeLabel: o.includeLabel };
    },
    nodeId: (r) => r.rowId,
    slotId: (r) => r.iconSlotId,
    labelId: (r) => r.labelId,
    selected: (r) => r.selected,
    liftAllowed: () => true,
  });
  return { playHover: lift.playHover };
};
