import { describe, expect, test } from "bun:test";
import { Box } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { defaultConfig } from "../config/config-schema";
import { makeFloats } from "./floats";
import { makeQuicklookSession } from "./ui-quicklook";

// Session single-instance guards: production wires ONE session (index.ts)
// and calls makeQuicklook ONCE (wiring/keymap.ts). A second call on the same
// session is a wiring bug and must fail loud instead of silently keeping
// the first ctx/renderer. The widget is never opened here, so the ctx only
// needs the construction-time surface.
const ctx: any = {
  byId: () => null,
  rootAdd: () => {},
  stripSelectable: () => {},
  colors: () => ({}),
  uiStyle: () => "solid",
  floats: makeFloats(),
  termW: () => 80,
  termH: () => 24,
  previewWidth: () => 40,
  escHintBtn: (id: string) => Box({ id }),
  drainIconQueue: () => {},
  setPointer: () => {},
  schedule: (fn: () => void) => fn(),
};

describe("quicklook session single-instance", () => {
  test("second makeQuicklook throws instead of silently keeping the first ctx", () => {
    const session = makeQuicklookSession();
    const first = session.makeQuicklook(ctx);
    expect(first).toBeTruthy();
    expect(() => session.makeQuicklook(ctx)).toThrow(/already has a live Quicklook/);
  });

  test("second setRenderer throws; null clears for re-register", () => {
    const session = makeQuicklookSession();
    session.setRenderer(() => {});
    expect(() => session.setRenderer(() => {})).toThrow(/already registered/);
    session.setRenderer(null);
    session.setRenderer(() => {});
  });

  test("refresh before any widget is a no-op", () => {
    expect(() => makeQuicklookSession().refresh()).not.toThrow();
  });
});

// Theme-switch repaint (wiring/settings floatRepaints calls quicklook.repaint
// while open): title fg follows the live accent and the body re-renders
// synchronously through the registered renderer.
describe("quicklook repaint", () => {
  test("repaint updates title fg and re-renders after a theme color change", async () => {
    const t = await createTestRenderer({ width: 100, height: 40 });
    try {
      let liveAccent = "#ff0000";
      let liveSidebarBg = defaultConfig.theme.sidebarBg;
      let renderCalls = 0;
      const session = makeQuicklookSession();
      session.setRenderer(() => {
        renderCalls++;
      });
      const ql = session.makeQuicklook({
        byId: (id: string) => t.renderer.root.findDescendantById(id) as any,
        rootAdd: (n: unknown) => t.renderer.root.add(n as any),
        stripSelectable: () => {},
        colors: () => ({ ...defaultConfig.theme, accent: liveAccent, sidebarBg: liveSidebarBg }),
        uiStyle: () => "solid",
        floats: makeFloats(),
        termW: () => 100,
        termH: () => 40,
        previewWidth: () => 40,
        escHintBtn: (id: string) => Box({ id, width: 3, height: 1 }),
        drainIconQueue: () => {},
        setPointer: () => {},
        schedule: (fn: () => void) => fn(),
      } as any);
      const fgInts = (): number[] => {
        const n: any = t.renderer.root.findDescendantById("tfm-quicklook-title");
        return n?.fg ? [...n.fg.toInts()] : [];
      };
      ql.open();
      await t.renderOnce();
      expect(fgInts()).toEqual([255, 0, 0, 255]);
      const before = renderCalls;
      liveAccent = "#00ff00";
      liveSidebarBg = "#101020";
      ql.repaint();
      await t.renderOnce();
      expect(fgInts()).toEqual([0, 255, 0, 255]);
      const esc: any = t.renderer.root.findDescendantById("tfm-quicklook-esc");
      expect([...esc.backgroundColor.toInts()]).toEqual([16, 16, 32, 255]);
      expect(renderCalls).toBeGreaterThan(before);
      ql.close();
      // closed: repaint is a panel-level no-op and must not throw
      expect(() => ql.repaint()).not.toThrow();
    } finally {
      t.renderer.destroy();
    }
  });
});
