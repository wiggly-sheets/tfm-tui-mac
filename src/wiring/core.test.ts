// --- Wiring-level test for core.panes.setTree (layout presets): the tree swap
// must reconcile the per-leaf state/scroller maps and repoint a dropped active
// pane, keyed by PaneId only. No renderer is touched, so a stub suffices;
// TFM_CONFIG points at a missing file for a hermetic default config. ---
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { defaultTree } from "../app/layout";
import { presetThreePane } from "../app/layout-presets";
import { wireCore } from "./core";

const prevConfig = process.env.TFM_CONFIG;

beforeAll(() => {
  process.env.TFM_CONFIG = "/nonexistent/tfm-core-test/config.toml";
});
afterAll(() => {
  if (prevConfig === undefined) delete process.env.TFM_CONFIG;
  else process.env.TFM_CONFIG = prevConfig;
});

const mkCore = () => wireCore({ renderer: () => ({}) as never, clipboard: () => null });

describe("core.panes.setTree", () => {
  test("adding p2 keeps existing state and repoints nothing", () => {
    const core = mkCore();
    core.panes.setTree(defaultTree());
    const p0 = core.panes.stateOf("p0");

    core.panes.setTree(presetThreePane());

    expect(core.panes.leafIds()).toEqual(["p0", "p1", "p2"]);
    expect(core.panes.stateOf("p0")).toBe(p0);
    expect(core.panes.stateOf("p2")).toBeDefined();
    expect(core.scrollerRefs.has("p2")).toBe(true);
  });

  test("dropping panes deletes their state and repoints the active pane", () => {
    const core = mkCore();
    core.panes.setTree(presetThreePane());
    core.panes.setActiveId("p2");
    const p1 = core.panes.stateOf("p1");

    core.panes.setTree({ kind: "leaf", id: "p0" });

    expect(core.panes.leafIds()).toEqual(["p0"]);
    expect(core.scrollerRefs.size).toBe(1);
    expect(core.panes.activeId).toBe("p0");
    // a dropped leaf keeps no state of its own: stateOf falls back to the
    // active one instead of surfacing the orphaned pane's AppState
    expect(core.panes.stateOf("p1")).not.toBe(p1);
  });

  test("the tree-change fan-out fires once per swap", () => {
    const core = mkCore();
    let fired = 0;
    core.panes.onTreeChange(() => {
      fired++;
    });
    core.panes.setTree(defaultTree());
    core.panes.setTree(presetThreePane());
    expect(fired).toBe(2);
  });
});
