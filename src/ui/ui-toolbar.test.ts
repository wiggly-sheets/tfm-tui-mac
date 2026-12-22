import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { destroyChildren } from "../lib/uiutil";
import { buildCrumbs, crumbItemIds, isNavigableTarget, makeToolbar, toolbarItemIds } from "./ui-toolbar";
import { RECENT_URI } from "../fs/uri";
import { archiveUri } from "../app/archive-nav";
import type { MaybeNode } from "../lib/node-like";

describe("isNavigableTarget", () => {
  test("real dirs pass, files and missing paths fail", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-toolbar-"));
    try {
      const file = path.join(dir, "f.txt");
      writeFileSync(file, "x");
      expect(isNavigableTarget(dir)).toBe(true);
      expect(isNavigableTarget(file)).toBe(false);
      expect(isNavigableTarget(path.join(dir, "nope"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("virtual places always navigate", () => {
    expect(isNavigableTarget(RECENT_URI)).toBe(true);
  });
});

describe("buildCrumbs", () => {
  test("real paths in home: Home + segments, each clickable", () => {
    expect(buildCrumbs("/home/u/Docs/x", "/home/u", "box")).toEqual([
      { label: "Home", icon: "home", target: "/home/u" },
      { label: "Docs", target: "/home/u/Docs" },
      { label: "x", target: "/home/u/Docs/x" },
    ]);
  });

  test("outside home: host base + absolute segments", () => {
    expect(buildCrumbs("/mnt/data", "/home/u", "box")).toEqual([
      { label: "box", icon: "desktop-tower", target: "/" },
      { label: "mnt", target: "/mnt" },
      { label: "data", target: "/mnt/data" },
    ]);
  });

  test("virtual places are a single named crumb", () => {
    expect(buildCrumbs(RECENT_URI, "/home/u", "box")).toEqual([{ label: "Recent", icon: "clock", target: RECENT_URI }]);
  });

  test("an archive cwd shows its real location, the file, then inner dirs", () => {
    const uri = archiveUri("/home/u/x.tar.gz", "a/b");
    const crumbs = buildCrumbs(uri, "/home/u", "box");
    expect(crumbs.map((c) => c.label)).toEqual(["Home", "x.tar.gz", "a", "b"]);
    expect(crumbs[1]).toEqual({
      label: "x.tar.gz",
      icon: "zip-box",
      target: archiveUri("/home/u/x.tar.gz"),
    });
    expect(crumbs[2]!.target).toBe(archiveUri("/home/u/x.tar.gz", "a"));
    expect(crumbs[3]!.target).toBe(archiveUri("/home/u/x.tar.gz", "a/b"));
    expect(crumbs.every((c) => !c.label.includes("%2F"))).toBe(true);
  });

  test("an archive at the root still gets a host-based chain", () => {
    expect(buildCrumbs(archiveUri("/x.rar"), "/home/u", "box").map((c) => c.label)).toEqual(["box", "x.rar"]);
  });
});

// Dual pane builds one toolbar per pane; this pins that each instance paints
// its OWN cwd (the wiring bug was both toolbars reading the active-pane
// facade, so the unfocused pane's top bar showed the focused pane's path).

const COLORS: any = {
  bg: "#111111",
  sidebarBg: "#000000",
  sidebarFg: "#cccccc",
  sidebarFgMuted: "#888888",
  accent: "#7aa2f7",
  accentBg: "#333333",
  hoverBg: "#222222",
  border: "#333333",
  divider: "#333333",
  white: "#ffffff",
};

const mkToolbar = (
  t: TestRendererSetup,
  prefix: string,
  cwd: string,
  hooks: {
    onAnimate?: (ids: string[]) => void;
    cwdOf?: () => string;
    search?: { visible(): boolean; clear(): void };
  } = {},
) =>
  makeToolbar({
    prefix,
    renderer: () => t.renderer,
    byId: (id) => t.renderer.root.findDescendantById(id),
    destroyChildren,
    stripSelectable: () => {},
    uiStyle: () => "solid",
    colors: () => COLORS,
    makeIconSlot: (name, states) => ({
      el: null,
      slotId: `s-${name}`,
      spec: { slotId: `s-${name}`, name, heightCells: 1, states, initialState: 0 },
    }),
    setIconState: () => {},
    closeFileMenu: () => {},
    blurTerminal: () => {},
    focusPane: () => {},
    transparentForce: () => false,
    setPointer: () => {},
    navigate: () => {},
    notify: () => {},
    canBack: () => false,
    canFwd: () => false,
    goBack: () => {},
    goFwd: () => {},
    openContextMenu: () => {},
    sortEntries: () => [],
    cwd: () => hooks.cwdOf?.() ?? cwd,
    animateCrumbs: hooks.onAnimate ?? (() => {}),
    home: "/home/u",
    searchVisible: () => hooks.search?.visible() ?? false,
    clearSearch: () => {
      hooks.search?.clear();
    },
  });

describe("makeToolbar (per pane)", () => {
  test("two instances paint their OWN crumb cwd, not a shared one", async () => {
    const t = await createTestRenderer({ width: 200, height: 6 });
    const tb0 = mkToolbar(t, "tfm-p0-", "/x/alpha");
    const tb1 = mkToolbar(t, "tfm-p1-", "/y/bravo");
    t.renderer.root.add(tb0.makeToolbarShell());
    t.renderer.root.add(tb1.makeToolbarShell());
    await t.renderOnce();
    tb0.renderCrumbs();
    tb1.renderCrumbs();
    await t.renderOnce();

    const frame = t.captureCharFrame();
    expect(frame).toContain("alpha");
    expect(frame).toContain("bravo");
    // each toolbar owns its prefixed crumb node
    expect(t.renderer.root.findDescendantById("tfm-p0-crumbs")).toBeTruthy();
    expect(t.renderer.root.findDescendantById("tfm-p1-crumbs")).toBeTruthy();
    t.renderer.destroy();
  });
});

describe("toolbar item ids (animation targets)", () => {
  // the probes only ask whether an id resolves; the stand-in carries just the id
  const mapById = (ids: string[]) => {
    const set = new Set(ids);
    return (id: string): MaybeNode => (set.has(id) ? ({ id } as unknown as MaybeNode) : null);
  };

  test("toolbarItemIds runs nav, crumbs, sort, search left-to-right", () => {
    const ids = [
      "tfm-p0-nav-back",
      "tfm-p0-nav-fwd",
      "tfm-p0-crumb-0",
      "tfm-p0-crumb-1",
      "tfm-p0-sort-btn",
      "tfm-p0-search-btn",
    ];
    expect(toolbarItemIds(mapById(ids), "tfm-p0-")).toEqual(ids);
  });

  test("absent fixed buttons are skipped, crumb probe stops at two consecutive misses", () => {
    const byId = mapById(["tfm-p0-nav-back", "tfm-p0-crumb-0", "tfm-p0-crumb-2", "tfm-p0-sort-btn"]);
    // crumb-1 missing but crumb-2 present: the probe tolerates one gap (deep
    // macOS/FUSE paths can skip an id) and stops at two in a row
    expect(crumbItemIds(byId, "tfm-p0-")).toEqual(["tfm-p0-crumb-0", "tfm-p0-crumb-2"]);
    expect(toolbarItemIds(byId, "tfm-p0-")).toEqual([
      "tfm-p0-nav-back",
      "tfm-p0-crumb-0",
      "tfm-p0-crumb-2",
      "tfm-p0-sort-btn",
    ]);
  });

  test("two consecutive misses stop the probe", () => {
    // crumb-0 present, crumb-1 and crumb-2 both missing -> stops after the gap
    const byId = mapById(["tfm-p0-crumb-0"]);
    expect(crumbItemIds(byId, "tfm-p0-", 5)).toEqual(["tfm-p0-crumb-0"]);
  });

  test("the crumb probe is capped (a registry that never misses can't loop forever)", () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(`tfm-p0-crumb-${i}`);
    expect(crumbItemIds(mapById(ids), "tfm-p0-", 5)).toHaveLength(5);
  });

  test("a path with more than 128 segments is not silently truncated", () => {
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) ids.push(`tfm-p0-crumb-${i}`);
    const byId = mapById(ids);
    expect(crumbItemIds(byId, "tfm-p0-", 256)).toHaveLength(200);
  });
});

describe("toolbar search button", () => {
  const click = (t: TestRendererSetup, id: string) => {
    const node = t.renderer.root.findDescendantById(id) as any;
    node.processMouseEvent({
      type: "down",
      button: 0,
      x: 0,
      y: 0,
      modifiers: { shift: false, alt: false, ctrl: false },
    });
  };

  test("hiding goes through the search module (query cleared + box blurred)", async () => {
    const t = await createTestRenderer({ width: 100, height: 6 });
    try {
      let visible = true;
      let clears = 0;
      const tb = mkToolbar(t, "tfm-p0-", "/x", {
        search: {
          visible: () => visible,
          clear: () => {
            clears++;
            visible = false;
          },
        },
      });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      const input = t.renderer.root.findDescendantById("tfm-p0-search") as any;
      input.visible = true; // the open box
      click(t, "tfm-p0-search-btn");
      expect(clears).toBe(1);
      // the button must NOT flip node.visible itself on the hide path: only the
      // search module owns the box (it also resets the query + blurs)
      expect(input.visible).toBe(true);
    } finally {
      t.renderer.destroy();
    }
  });

  test("showing reveals and focuses the box", async () => {
    const t = await createTestRenderer({ width: 100, height: 6 });
    try {
      const tb = mkToolbar(t, "tfm-p0-", "/x", {
        search: { visible: () => false, clear: () => {} },
      });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      click(t, "tfm-p0-search-btn");
      const input = t.renderer.root.findDescendantById("tfm-p0-search") as any;
      expect(input.visible).toBe(true);
    } finally {
      t.renderer.destroy();
    }
  });
});

describe("renderCrumbs directory-change animation", () => {
  test("first build records the crumbs without animating (boot is the intro's job)", async () => {
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      const seen: string[][] = [];
      const tb = mkToolbar(t, "tfm-p0-", "/x/alpha", { onAnimate: (ids) => seen.push(ids) });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      await t.renderOnce();
      expect(seen).toEqual([]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("drilling down animates ONLY the new crumbs (shared prefix stays put)", async () => {
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      let cwd = "/x/alpha";
      const seen: string[][] = [];
      const tb = mkToolbar(t, "tfm-p0-", cwd, { onAnimate: (ids) => seen.push(ids), cwdOf: () => cwd });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      cwd = "/x/alpha/beta";
      tb.renderCrumbs();
      // crumbs are [/, /x, /x/alpha] then [/, /x, /x/alpha, /x/alpha/beta]
      expect(seen).toEqual([["tfm-p0-crumb-3"]]);
      tb.renderCrumbs();
      expect(seen).toHaveLength(1);
    } finally {
      t.renderer.destroy();
    }
  });

  test("going up animates nothing (nothing new appeared)", async () => {
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      let cwd = "/x/alpha/beta";
      const seen: string[][] = [];
      const tb = mkToolbar(t, "tfm-p0-", cwd, { onAnimate: (ids) => seen.push(ids), cwdOf: () => cwd });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      cwd = "/x/alpha";
      tb.renderCrumbs();
      expect(seen).toEqual([]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("lateral move animates from the first divergent crumb", async () => {
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      let cwd = "/x/alpha";
      const seen: string[][] = [];
      const tb = mkToolbar(t, "tfm-p0-", cwd, { onAnimate: (ids) => seen.push(ids), cwdOf: () => cwd });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      cwd = "/x/gamma";
      tb.renderCrumbs();
      // [/, /x] shared, /x/gamma is new at index 2
      expect(seen).toEqual([["tfm-p0-crumb-2"]]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("unrelated base animates the whole row (no shared prefix)", async () => {
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      let cwd = "/x/alpha";
      const seen: string[][] = [];
      const tb = mkToolbar(t, "tfm-p0-", cwd, { onAnimate: (ids) => seen.push(ids), cwdOf: () => cwd });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      cwd = RECENT_URI;
      tb.renderCrumbs();
      expect(seen).toEqual([["tfm-p0-crumb-0"]]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("same-cwd rebuilds stay silent (retheme, watcher, search)", async () => {
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      const seen: string[][] = [];
      const tb = mkToolbar(t, "tfm-p0-", "/x/alpha", { onAnimate: (ids) => seen.push(ids) });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      tb.renderCrumbs();
      tb.renderCrumbs();
      expect(seen).toEqual([]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("an unchanged path reuses the crumb nodes instead of rebuilding them", async () => {
    // renderAll calls renderCrumbs on every repaint: a destroy/rebuild there
    // recreated every crumb + icon slot (and reset an in-progress path edit)
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      const tb = mkToolbar(t, "tfm-p0-", "/x/alpha");
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      await t.renderOnce();
      const crumb = t.renderer.root.findDescendantById("tfm-p0-crumb-0");
      expect(crumb).toBeTruthy();
      tb.renderCrumbs();
      expect(t.renderer.root.findDescendantById("tfm-p0-crumb-0")).toBe(crumb);
    } finally {
      t.renderer.destroy();
    }
  });

  test("a signature change while editing keeps the typed value and the same input", async () => {
    // the sweep used to run before the lookup, so "existing" was always null:
    // every signature change (cwd/theme flip mid-edit) destroyed the editor
    // and rebuilt it from cwd, losing the typed text and cursor
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      let cwd = "/x/alpha";
      const tb = mkToolbar(t, "tfm-p0-", cwd, { cwdOf: () => cwd });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      tb.enterPathEdit();
      const input = t.renderer.root.findDescendantById("tfm-p0-path-input") as any;
      expect(input).toBeTruthy();
      input.value = "/typed/but/not/committed";
      input.cursorOffset = 6;
      cwd = "/x/alpha/beta";
      tb.renderCrumbs();
      const after = t.renderer.root.findDescendantById("tfm-p0-path-input") as any;
      expect(after).toBe(input);
      expect(after.value).toBe("/typed/but/not/committed");
      expect(after.cursorOffset).toBe(6);
    } finally {
      t.renderer.destroy();
    }
  });

  test("path-edit rebuilds never animate", async () => {
    const t = await createTestRenderer({ width: 200, height: 6 });
    try {
      const cwd = "/x/alpha";
      const seen: string[][] = [];
      const tb = mkToolbar(t, "tfm-p0-", cwd, { onAnimate: (ids) => seen.push(ids), cwdOf: () => cwd });
      t.renderer.root.add(tb.makeToolbarShell());
      await t.renderOnce();
      tb.renderCrumbs();
      tb.enterPathEdit();
      tb.renderCrumbs();
      expect(seen).toEqual([]);
      tb.exitPathEdit();
      expect(seen).toEqual([]);
    } finally {
      t.renderer.destroy();
    }
  });
});
