import { describe, expect, test } from "bun:test";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSelection, type SelTileRef, type SelectionCtx } from "./selection";
import { fmtBytes } from "../fs/propsinfo";
import { TileVisual } from "./grid-input";
import type { IconSpec } from "../ui/ui-slots";

const COLORS: any = {
  bg: "#111111",
  hoverBg: "#222222",
  accent: "#7aa2f7",
  accentBg: "#333333",
  sidebarFg: "#aaaaaa",
  sidebarFgMuted: "#666666",
  white: "#ffffff",
};

// yield the loop until the status lands: the stat pass is real fs work, so the
// wait is on the observable result, never on a fixed duration
const settleUntil = async (cond: () => boolean): Promise<void> => {
  // Wall-clock deadline, not an iteration count: 2000 setImmediate turns
  // elapse in ~10ms, far less than a loaded fs callback takes (flake).
  const deadline = Date.now() + 3000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("settleUntil timeout");
    await new Promise((r) => setImmediate(r));
  }
};

const makeHarness = () => {
  const nodes = new Map<string, any>();
  const byId = (id: string): any => nodes.get(id);
  const iconEvents: Array<{ key: string; mode: number }> = [];
  const previews: number[] = [];
  const scrolls: any[] = [];
  const cutKeys = new Set<string>();
  let scroller: any = null;

  const ctx: SelectionCtx = {
    colors: () => COLORS,
    uiStyle: () => "solid",
    byId,
    setText: (id, text) => {
      const n = nodes.get(id);
      if (n) n.content = text;
    },
    setIconState: (spec: any, mode: number) => {
      if (spec) iconEvents.push({ key: spec.__key, mode });
    },
    isCutKey: (k: string) => cutKeys.has(k),
    scroller: () => scroller,
    viewH: () => 4,
    rowHInit: () => 3,
    renderPreview: () => {
      previews.push(1);
    },
  };
  const sel = makeSelection(ctx);

  const addTile = (key: string, isDir = false, withIconSpec = true): void => {
    const tileId = `tile:${key}`;
    const labelId = `label:${key}`;
    nodes.set(tileId, { id: tileId });
    nodes.set(labelId, { id: labelId });
    const ref: SelTileRef = {
      selected: false,
      baseFg: COLORS.sidebarFg,
      tileId,
      labelId,
      isDir,
      ...(withIconSpec
        ? // a marker spec: the test only asserts identity, not the icon surface
          { iconSpec: { __key: key } as unknown as IconSpec }
        : { iconSlotId: `slot:${key}` }),
    };
    if (!withIconSpec) nodes.set(`slot:${key}`, { id: `slot:${key}`, opacity: 1 });
    sel.tileRefs.set(key, ref);
  };

  return {
    sel,
    ctx,
    nodes,
    iconEvents,
    previews,
    scrolls,
    cutKeys,
    addTile,
    setScroller: (s: any) => {
      scroller = s;
    },
  };
};

describe("selectTileAt", () => {
  test("selects the tile, moves focus, requests a preview", () => {
    const h = makeHarness();
    h.sel.setFocusKeys(["a", "b", "c"]);
    ["a", "b", "c"].forEach((k) => {
      h.addTile(k);
    });
    expect(h.sel.selectTileAt(1)).toBe(true);
    expect(h.sel.focusIdx()).toBe(1);
    expect(h.sel.tileRefs.get("b")!.selected).toBe(true);
    expect(h.sel.tileRefs.get("a")!.selected).toBe(false);
    expect(h.previews.length).toBe(1);
    expect(h.iconEvents.some((e) => e.key === "b" && e.mode === 2)).toBe(true);
  });

  test("out-of-bounds is a no-op that keeps the current selection", () => {
    const h = makeHarness();
    h.sel.setFocusKeys(["a", "b"]);
    h.addTile("a");
    h.addTile("b");
    h.sel.selectTileAt(0);
    expect(h.sel.selectTileAt(5)).toBe(false);
    expect(h.sel.tileRefs.get("a")!.selected).toBe(true);
    expect(h.sel.focusIdx()).toBe(0);
  });
});

describe("moveFocus", () => {
  test("starts at tile 0 from an unfocused grid", () => {
    const h = makeHarness();
    h.sel.setFocusKeys(["a", "b", "c"]);
    ["a", "b", "c"].forEach((k) => {
      h.addTile(k);
    });
    expect(h.sel.moveFocus(0, 1)).toBe(true);
    expect(h.sel.focusIdx()).toBe(0);
  });

  test("pages by colsAtBuild and clamps at both ends", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c", "d", "e", "f"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.setCols(3);
    h.sel.selectTileAt(1);
    h.sel.moveFocus(0, 1); // 1 -> 4
    expect(h.sel.focusIdx()).toBe(4);
    h.sel.moveFocus(0, 1); // 4 -> 7 clamped to 5
    expect(h.sel.focusIdx()).toBe(5);
    h.sel.moveFocus(1, 0); // clamped
    expect(h.sel.focusIdx()).toBe(5);
    h.sel.moveFocus(0, -1); // 5 -> 2
    expect(h.sel.focusIdx()).toBe(2);
    h.sel.moveFocus(-1, 0); // 2 -> 1
    expect(h.sel.focusIdx()).toBe(1);
  });

  test("moving with nowhere to go returns false", () => {
    const h = makeHarness();
    h.sel.setFocusKeys(["a"]);
    h.addTile("a");
    h.sel.selectTileAt(0);
    expect(h.sel.moveFocus(-1, 0)).toBe(false);
    expect(h.sel.moveFocus(0, 1)).toBe(false);
  });

  test("empty grid never moves", () => {
    const h = makeHarness();
    expect(h.sel.moveFocus(0, 1)).toBe(false);
  });

  test("plain moves re-anchor so a later extend starts at the focus", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c", "d"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectTileAt(1);
    expect(h.sel.selAnchor()).toBe(1);
    h.sel.moveFocus(0, 1); // plain nav 1 -> 2
    expect(h.sel.focusIdx()).toBe(2);
    // extend now measures from the moved focus (was 1, jumping to 2..3)
    expect(h.sel.selAnchor()).toBe(2);
    h.sel.selectRange(h.sel.selAnchor()!, 3);
    expect(h.sel.selPaths().map((p) => p.path)).toEqual(["c", "d"]);
    // range-extend keeps its own anchor across the focus jump
    h.sel.selectTileAt(0, true);
    expect(h.sel.selAnchor()).toBe(2);
  });
});

describe("selectRange / selectAll / clearTileSelection", () => {
  test("range is inclusive, cleared first, clamped to the grid", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c", "d", "e"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectTileAt(0);
    h.sel.selectRange(4, 1); // reversed args select 1..4
    expect(h.sel.tileRefs.get("a")!.selected).toBe(false);
    for (const k of ["b", "c", "d", "e"]) expect(h.sel.tileRefs.get(k)!.selected).toBe(true);

    h.sel.selectRange(-5, 2);
    for (const k of ["a", "b", "c"]) expect(h.sel.tileRefs.get(k)!.selected).toBe(true);
    for (const k of ["d", "e"]) expect(h.sel.tileRefs.get(k)!.selected).toBe(false);
  });

  test("selPaths carries isDir; selectAll marks everything; clear empties", () => {
    const h = makeHarness();
    const keys = ["d1/", "f.txt"];
    h.sel.setFocusKeys(keys);
    h.addTile("d1/", true);
    h.addTile("f.txt");
    h.sel.selectAll();
    const paths = h.sel.selPaths();
    expect(paths.map((p) => p.path).sort()).toEqual(["d1/", "f.txt"]);
    expect(paths.find((p) => p.path === "d1/")!.isDir).toBe(true);
    h.sel.clearTileSelection();
    expect(h.sel.selPaths()).toEqual([]);
  });
});

describe("toggleFocused / invertSelection", () => {
  test("toggleFocused flips only the focused tile, focus stays put", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectTileAt(1);
    expect(h.sel.toggleFocused()).toBe(true);
    expect(h.sel.tileRefs.get("b")!.selected).toBe(false);
    expect(h.sel.focusIdx()).toBe(1);
    expect(h.sel.toggleFocused()).toBe(true);
    expect(h.sel.tileRefs.get("b")!.selected).toBe(true);
    expect(h.sel.selPaths().map((p) => p.path)).toEqual(["b"]);
  });

  test("toggleFocused with no cursor seeds tile 0 (space works on a fresh listing)", () => {
    const h = makeHarness();
    const keys = ["a", "b"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    expect(h.sel.toggleFocused()).toBe(true);
    expect(h.sel.focusIdx()).toBe(0);
    expect(h.sel.tileRefs.get("a")!.selected).toBe(true);
  });

  test("invertSelection flips every tile", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectTileAt(0);
    h.sel.invertSelection();
    expect(
      h.sel
        .selPaths()
        .map((p) => p.path)
        .sort(),
    ).toEqual(["b", "c"]);
    h.sel.invertSelection();
    expect(h.sel.selPaths().map((p) => p.path)).toEqual(["a"]);
  });
});

describe("setTileVisual", () => {
  test("unknown tile key is a no-op", () => {
    const h = makeHarness();
    expect(() => h.sel.setTileVisual("ghost", TileVisual.Selected)).not.toThrow();
  });

  test("Rest over a cut key paints the cut state (dimmed slot, muted label)", () => {
    const h = makeHarness();
    h.addTile("thumb.png", false, false); // thumbnail slot: no iconSpec
    h.cutKeys.add("thumb.png");
    h.sel.setTileVisual("thumb.png", TileVisual.Rest);
    // setIconState guards !spec (ui-slots.ts) — thumbnails signal cut via opacity
    expect(h.iconEvents).toEqual([]);
    expect(h.nodes.get("slot:thumb.png").opacity).toBe(0.45);
    expect(h.nodes.get("label:thumb.png").fg).toBe(COLORS.sidebarFgMuted);
  });

  test("selected mode tints the label accent and fills the tile", () => {
    const h = makeHarness();
    h.addTile("a");
    h.sel.setTileVisual("a", TileVisual.Selected);
    expect(h.nodes.get("label:a").fg).toBe(COLORS.accent);
    expect(h.nodes.get("tile:a").backgroundColor).toBe(COLORS.accentBg);
  });

  test("transparent-bg force clears the rest fill (terminal shows through)", () => {
    const h = makeHarness();
    (h.ctx as SelectionCtx).transparentForce = () => true;
    h.addTile("a");
    h.sel.setTileVisual("a", TileVisual.Rest);
    expect(h.nodes.get("tile:a").backgroundColor).toBe("transparent");
    // selection keeps its fill under force
    h.sel.setTileVisual("a", TileVisual.Selected);
    expect(h.nodes.get("tile:a").backgroundColor).toBe(COLORS.accentBg);
  });

  test("inactive pane dim: rest paints a dim lift of bg, user states keep their own fills", () => {
    const h = makeHarness();
    // a dark bg — the lift goes UP (toward white), never near-black
    (h.ctx as SelectionCtx).colors = () => ({ ...COLORS, bg: "#1a1b26" });
    (h.ctx as SelectionCtx).isActive = () => false;
    (h.ctx as SelectionCtx).dimInactivePanes = () => true;
    h.addTile("a");
    h.sel.setTileVisual("a", TileVisual.Rest);
    expect(h.nodes.get("tile:a").backgroundColor).toBe("#2a2b35");
    // hover/selected/cut read regardless of pane focus
    h.sel.setTileVisual("a", TileVisual.Hover);
    expect(h.nodes.get("tile:a").backgroundColor).toBe(COLORS.hoverBg);
    h.sel.setTileVisual("a", TileVisual.Selected);
    expect(h.nodes.get("tile:a").backgroundColor).toBe(COLORS.accentBg);
    h.sel.setTileVisual("a", TileVisual.Rest);
    expect(h.nodes.get("tile:a").backgroundColor).toBe("#2a2b35");
  });

  test("inactive dim is off when the feature is absent or the pane is active", () => {
    const h = makeHarness();
    (h.ctx as SelectionCtx).colors = () => ({ ...COLORS, bg: "#1a1b26" });
    (h.ctx as SelectionCtx).isActive = () => false;
    h.addTile("a");
    h.sel.setTileVisual("a", TileVisual.Rest);
    // dim feature NOT wired: inactive pane still rests on bg
    expect(h.nodes.get("tile:a").backgroundColor).toBe("#1a1b26");
    // dim on: inactive pane dims
    (h.ctx as SelectionCtx).dimInactivePanes = () => true;
    h.sel.setTileVisual("a", TileVisual.Rest);
    expect(h.nodes.get("tile:a").backgroundColor).toBe("#2a2b35");
    // active pane: rest stays bare (the configured bg, not the dim lift)
    (h.ctx as SelectionCtx).isActive = () => true;
    h.sel.setTileVisual("a", TileVisual.Rest);
    expect(h.nodes.get("tile:a").backgroundColor).toBe("#1a1b26");
  });
});

describe("refreshCutVisuals", () => {
  test("repaints only unselected tiles, tracking the clipboard", () => {
    const h = makeHarness();
    h.sel.setFocusKeys(["a", "b"]);
    h.addTile("a");
    h.addTile("b");
    h.cutKeys.add("a");
    h.sel.selectTileAt(0); // select "a"
    h.iconEvents.length = 0;
    h.sel.refreshCutVisuals();
    // "a" is selected -> untouched; "b" is not cut -> plain rest paint
    expect(h.iconEvents).toEqual([{ key: "b", mode: 0 }]);
  });
});

describe("updateSelectionStatusReal", () => {
  test("empty selection clears the status line", () => {
    const h = makeHarness();
    h.nodes.set("tfm-status-label", { id: "tfm-status-label", content: "stale" });
    h.sel.updateSelectionStatusReal();
    expect(h.nodes.get("tfm-status-label").content).toBe("");
  });

  test("single file reports its size", async () => {
    const h = makeHarness();
    h.nodes.set("tfm-status-label", { id: "tfm-status-label", content: "" });
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-sel-"));
    try {
      const f = path.join(dir, "f.bin");
      writeFileSync(f, "abc"); // 3 bytes -> "3 B"
      h.sel.setFocusKeys([f]);
      h.addTile(f);
      h.sel.selectTileAt(0);
      h.sel.updateSelectionStatusReal();
      const status = h.nodes.get("tfm-status-label");
      await settleUntil(() => status.content === "1 selected · 3 B");
      expect(status.content).toBe("1 selected · 3 B");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("single dir reports its contained item count", async () => {
    const h = makeHarness();
    h.nodes.set("tfm-status-label", { id: "tfm-status-label", content: "" });
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-sel-"));
    try {
      mkdirSync(path.join(dir, "sub"));
      writeFileSync(path.join(dir, "sub", "x"), "x");
      writeFileSync(path.join(dir, "sub", "y"), "y");
      h.sel.setFocusKeys([path.join(dir, "sub")]);
      h.addTile(path.join(dir, "sub"), true);
      h.sel.selectTileAt(0);
      h.sel.updateSelectionStatusReal();
      const status = h.nodes.get("tfm-status-label");
      await settleUntil(() => status.content === "1 selected · 2 items");
      expect(status.content).toBe("1 selected · 2 items");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("onSelection fires on change and dedupes repeats (rubber-band spam)", () => {
    const h = makeHarness();
    const seen: string[][] = [];
    (h.ctx as { onSelection?: (paths: string[]) => void }).onSelection = (paths) => seen.push(paths);
    h.addTile("/a");
    h.sel.setFocusKeys(["/a"]);
    // selectTileAt clears first: the first observation (empty) reaches the
    // stream because "nothing emitted yet" is not the empty signature
    h.sel.selectTileAt(0);
    h.sel.updateSelectionStatusReal();
    expect(seen).toEqual([[], ["/a"]]);
    // rebuilds/rubber-band moves re-call with unchanged paths — silent
    h.sel.updateSelectionStatusReal();
    h.sel.updateSelectionStatusReal();
    expect(seen).toEqual([[], ["/a"]]);
    // real changes fire (selectTileAt clears first — the empty intermediate
    // is a genuine change, not spam)
    h.addTile("/b");
    h.sel.setFocusKeys(["/a", "/b"]);
    h.sel.selectTileAt(1);
    h.sel.updateSelectionStatusReal();
    expect(seen).toEqual([[], ["/a"], [], ["/b"]]);
  });

  test("link+target total is on-disk cost (link bytes, not double target)", async () => {
    const h = makeHarness();
    h.nodes.set("tfm-status-label", { id: "tfm-status-label", content: "" });
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-sel-"));
    try {
      const f = path.join(dir, "f.bin");
      writeFileSync(f, "hello world"); // 11 bytes
      const link = path.join(dir, "l.bin");
      symlinkSync(f, link);
      // on-disk cost: file bytes + the link's own bytes (transfer preserves links)
      const total = lstatSync(f).size + lstatSync(link).size;
      h.sel.setFocusKeys([f, link]);
      h.addTile(f);
      h.addTile(link);
      h.sel.selectAll();
      h.sel.updateSelectionStatusReal();
      const status = h.nodes.get("tfm-status-label");
      await settleUntil(() => status.content === `2 selected · ${fmtBytes(total)}`);
      expect(status.content).toBe(`2 selected · ${fmtBytes(total)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hardlink pair counts shared bytes once (inode dedupe)", async () => {
    const h = makeHarness();
    h.nodes.set("tfm-status-label", { id: "tfm-status-label", content: "" });
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-sel-"));
    try {
      const f = path.join(dir, "f.bin");
      writeFileSync(f, "hello world"); // 11 bytes
      const g = path.join(dir, "g.bin");
      linkSync(f, g); // same inode, two names
      h.sel.setFocusKeys([f, g]);
      h.addTile(f);
      h.addTile(g);
      h.sel.selectAll();
      h.sel.updateSelectionStatusReal();
      const status = h.nodes.get("tfm-status-label");
      await settleUntil(() => status.content === `2 selected · ${fmtBytes(lstatSync(f).size)}`);
      expect(status.content).toBe(`2 selected · ${fmtBytes(lstatSync(f).size)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a newer status request wins over a still-in-flight older one", async () => {
    const h = makeHarness();
    h.nodes.set("tfm-status-label", { id: "tfm-status-label", content: "" });
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-sel-"));
    try {
      mkdirSync(path.join(dir, "slowdir"));
      const f = path.join(dir, "quick.txt");
      writeFileSync(f, "ab");
      h.addTile(path.join(dir, "slowdir"), true);
      h.addTile(f);
      h.sel.setFocusKeys([path.join(dir, "slowdir"), f]);

      h.sel.selectTileAt(0); // dir -> async stat path
      h.sel.updateSelectionStatusReal();
      h.sel.selectTileAt(1); // file -> newer generation
      h.sel.updateSelectionStatusReal();
      const status = h.nodes.get("tfm-status-label");
      await settleUntil(() => status.content === "1 selected · 2 B");
      expect(status.content).toBe("1 selected · 2 B");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("tileStates", () => {
  test("dim swaps the normal fg for the muted one; index 3 is the cut state", () => {
    const h = makeHarness();
    const norm = h.sel.tileStates(false);
    const dim = h.sel.tileStates(true);
    expect(norm[0]!.fg).toBe(COLORS.sidebarFg);
    expect(dim[0]!.fg).toBe(COLORS.sidebarFgMuted);
    expect(norm[3]!.fg).toBe(COLORS.sidebarFgMuted);
    expect(norm[2]!.bg).toBe(COLORS.accentBg);
  });
});

describe("selection model: cursor distinct from selection", () => {
  test("arrow movement keeps the selected set and only moves the cursor", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c", "d"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectTileAt(0);
    h.sel.selectAll();
    h.sel.moveFocus(0, 1);
    expect(
      h.sel
        .selPaths()
        .map((p) => p.path)
        .sort(),
    ).toEqual(["a", "b", "c", "d"]);
    expect(h.sel.focusIdx()).toBe(1);
  });

  test("space+down+space builds a two-tile set (toggle keeps the cursor put)", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.toggleFocused(); // focuses + selects a
    h.sel.moveFocus(0, 1); // cursor b, a stays selected
    h.sel.toggleFocused();
    expect(
      h.sel
        .selPaths()
        .map((p) => p.path)
        .sort(),
    ).toEqual(["a", "b"]);
    expect(h.sel.focusIdx()).toBe(1);
  });

  test("unselected cursor paints the accent cue over the rest surface", () => {
    const h = makeHarness();
    const keys = ["a", "b"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectAll();
    h.sel.moveCursorTo(1); // cursor b (selected)
    h.sel.toggleFocused(); // b off, cursor stays on b
    expect(h.sel.tileRefs.get("b")!.selected).toBe(false);
    // accent icon raster (state 1) and accent label, but the REST tile fill
    expect(h.iconEvents.some((e) => e.key === "b" && e.mode === 1)).toBe(true);
    expect(h.nodes.get("label:b").fg).toBe(COLORS.accent);
    expect(h.nodes.get("tile:b").backgroundColor).toBe(COLORS.bg);
  });

  test("only one cursor is painted: the old tile falls back to rest", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectAll();
    h.sel.moveCursorTo(1);
    h.sel.toggleFocused(); // b unselected -> b is the cursor cue
    expect(h.iconEvents.filter((e) => e.key === "b").at(-1)?.mode).toBe(1);
    h.sel.moveFocus(0, 1); // cursor c; b is no longer the cursor
    expect(h.iconEvents.filter((e) => e.key === "b").at(-1)?.mode).toBe(0);
  });

  test("explicit selectTileAt still replaces the selection", () => {
    const h = makeHarness();
    const keys = ["a", "b"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectAll();
    h.sel.selectTileAt(1);
    expect(h.sel.selPaths().map((p) => p.path)).toEqual(["b"]);
  });

  test("ensureCursor seeds tile 0 when the previous focus key vanished", () => {
    const h = makeHarness();
    h.sel.setFocusKeys(["a", "b"]);
    h.addTile("a");
    h.addTile("b");
    h.sel.setFocusIdx(-1);
    h.sel.ensureCursor();
    expect(h.sel.focusIdx()).toBe(0);
    // cursor-only: Enter works, but nothing is selected until the user acts
    expect(h.sel.tileRefs.get("a")!.selected).toBe(false);
    // empty listing keeps the -1 (nothing to land on)
    h.sel.setFocusKeys([]);
    h.sel.ensureCursor();
    expect(h.sel.focusIdx()).toBe(-1);
  });

  test("after a real build the selection follows the cursor (no stale file)", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.ensureCursor(); // fresh listing: cursor at 0, nothing selected
    expect(h.sel.selPaths()).toEqual([]);
    h.sel.moveFocus(0, 1);
    expect(h.sel.selPaths().map((p) => p.path)).toEqual(["b"]); // cursor == selection
    h.sel.moveFocus(0, 1);
    expect(h.sel.selPaths().map((p) => p.path)).toEqual(["c"]);
  });

  test("space+down+space from a fresh listing builds a two-tile set", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.ensureCursor();
    h.sel.toggleFocused(); // select a
    h.sel.moveFocus(0, 1); // cursor b, a stays
    h.sel.toggleFocused(); // add b
    expect(
      h.sel
        .selPaths()
        .map((p) => p.path)
        .sort(),
    ).toEqual(["a", "b"]);
  });

  test("a mouse-built set (band/ctrl-click) survives plain arrow movement", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c", "d"];
    h.sel.setFocusKeys(keys);
    for (const k of keys) h.addTile(k);
    h.sel.ensureCursor();
    // band-style mutation: clear then select b/c/d directly (finalizeBand and
    // ctrl-click do the same without setting the internal explicit flag)
    h.sel.clearTileSelection();
    for (const k of ["b", "c", "d"]) {
      h.sel.tileRefs.get(k)!.selected = true;
    }
    h.sel.setFocusIdx(1);
    h.sel.moveFocus(0, 1);
    expect(
      h.sel
        .selPaths()
        .map((p) => p.path)
        .sort(),
    ).toEqual(["b", "c", "d"]);
  });
});

describe("keyboard scrolling", () => {
  test("selectTileAt scrolls down when the row falls below the viewport", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c", "d", "e", "f"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.setCols(3);
    h.sel.setRowH(3);
    const scroller: any = { scrollTop: 0, scrollTo: (o: any) => h.scrolls.push(o) };
    h.setScroller(scroller);
    h.sel.selectTileAt(5); // row 1 (6/3): (1+1)*3=6 > 0+4 -> scroll to y=2
    expect(h.scrolls).toEqual([{ x: 0, y: 2 }]);
  });

  test("selectTileAt scrolls up when the row is above the viewport", () => {
    const h = makeHarness();
    const keys = ["a", "b", "c", "d", "e", "f"];
    h.sel.setFocusKeys(keys);
    keys.forEach((k) => {
      h.addTile(k);
    });
    h.sel.setCols(3);
    h.sel.setRowH(3);
    const scroller: any = { scrollTop: 6, scrollTo: (o: any) => h.scrolls.push(o) };
    h.setScroller(scroller);
    h.sel.selectTileAt(0); // row 0: 0 < 6 -> scroll to y=0
    expect(h.scrolls).toEqual([{ x: 0, y: 0 }]);
  });
});

describe("selectPaths (plugin api.select)", () => {
  test("selects the listed paths, ignores unknown ones, focuses the first match", () => {
    const h = makeHarness();
    h.sel.setFocusKeys(["a", "b", "c"]);
    ["a", "b", "c"].forEach((k) => {
      h.addTile(k);
    });
    h.sel.selectPaths(["c", "/nope", "a"]);
    expect(h.sel.tileRefs.get("a")!.selected).toBe(true);
    expect(h.sel.tileRefs.get("c")!.selected).toBe(true);
    expect(h.sel.tileRefs.get("b")!.selected).toBe(false);
    expect(h.sel.focusIdx()).toBe(0); // first match in focus order
    expect(
      h.sel
        .selPaths()
        .map((s) => s.path)
        .sort(),
    ).toEqual(["a", "c"]);
  });

  test("an all-unknown list clears the selection", () => {
    const h = makeHarness();
    h.sel.setFocusKeys(["a"]);
    h.addTile("a");
    h.sel.selectTileAt(0);
    h.sel.selectPaths(["/nope"]);
    expect(h.sel.tileRefs.get("a")!.selected).toBe(false);
    expect(h.sel.selPaths()).toEqual([]);
  });
});
