// --- renderAll orchestration: the ONE repaint path. Tab-sync and cwd-sync
// run first (chip titles must not lag a switch), then every named step through
// safeRenderStep so one throwing widget cannot blank the rest, in insertion
// order. Steps are fired synchronously and are not awaited; an async step
// (grid) chains its own follow-ups. The session save is scheduled last so the
// write sees the settled state. Steps arrive as a record of closures — index
// wires them to the live widgets via arrows. ---

import { safeRenderStep } from "../lib/uiutil";
import { debugLog, isDebug } from "./log";
import type { AppState } from "./nav";
import type { SystemPlaces } from "../fs/places";

export type RenderAllCtx = {
  state: AppState;
  syncTabFromState(): void;
  scheduleSaveSession(): void;
  log(msg: string): void;
  steps: Record<string, (sys?: SystemPlaces) => void | Promise<void>>;
  // dual pane: sync EVERY pane's cwd from its history, not just the active one
  // (the active `state` facade handles its own). Optional for single-pane tests.
  syncPaneCwds?(): void;
};

export const makeRenderAll = (ctx: RenderAllCtx): ((sys?: SystemPlaces) => void) => {
  // NOTE (accepted as-is): the names list is derived fresh on every call, so
  // steps added/removed after makeRenderAll is created are picked up by the
  // next render. Removed steps are already safe (the loop skips a missing
  // step); only *added* steps were ever invisible, and this closes that one
  // direction. Object.keys on ~10 entries per render is free. No tradeoff.
  return (sys?: SystemPlaces) => {
    ctx.syncTabFromState();
    ctx.state.cwd = ctx.state.history[ctx.state.histIdx] ?? ctx.state.cwd;
    ctx.syncPaneCwds?.();
    for (const name of Object.keys(ctx.steps)) {
      const step = ctx.steps[name];
      if (!step) continue;
      // per-step timings feed slow-boot reports; measured always (ns-cheap),
      // logged only under --debug so hot-path renders stay quiet
      const t0 = isDebug ? performance.now() : 0;
      safeRenderStep(name, () => step(sys), ctx.log);
      if (isDebug) debugLog(`render: ${name} ${Math.round(performance.now() - t0)}ms`);
    }
    ctx.scheduleSaveSession();
  };
};
