import { describe, expect, test } from "bun:test";
import { paneIdOf, paneIndexOf } from "./layout";
import {
  activeFacade,
  activeMapFacade,
  currentViewSlot,
  getMap,
  makeLeafRegistry,
  mergedMapFacade,
  nextViewSlot,
  pluginViewIdOf,
  pointPaneAt,
  setPluginViewId,
  viewCycle,
  viewModeFor,
} from "./panes";

// A two-slot stand-in for the app's per-leaf state map: the facades below are
// generic, so the tests exercise them over plain local objects.
const twoStates = <T>(first: T, second: T) => {
  let active: 0 | 1 = 0;
  return {
    states: [first, second] as [T, T],
    activeState: (): T => (active === 0 ? first : second),
    toggle: (): void => {
      active = active === 0 ? 1 : 0;
    },
    set: (i: 0 | 1): void => {
      active = i;
    },
  };
};

describe("pane id <-> index helpers", () => {
  test("paneIndexOf parses p<n> ids and rejects others", () => {
    expect(paneIndexOf("p0")).toBe(0);
    expect(paneIndexOf("p1")).toBe(1);
    expect(paneIndexOf("p12")).toBe(12);
    expect(paneIndexOf("foo")).toBe(-1);
  });
  test("paneIdOf inverts the index", () => {
    expect(paneIdOf(0)).toBe("p0");
    expect(paneIdOf(3)).toBe("p3");
  });
});

describe("getMap", () => {
  test("returns stored falsy values instead of treating them as missing", () => {
    const m = new Map<string, unknown>([
      ["zero", 0],
      ["empty", ""],
      ["no", false],
      ["nil", null],
    ]);
    expect(getMap(m, "zero")).toBe(0);
    expect(getMap(m, "empty")).toBe("");
    expect(getMap(m, "no")).toBe(false);
    expect(getMap(m, "nil")).toBeNull();
  });

  test("throws only for a genuinely absent key", () => {
    expect(() => getMap(new Map<string, number>(), "nope")).toThrow("missing map entry nope");
  });
});
describe("pointPaneAt", () => {
  test("moves a pane's active tab to a dir with fresh one-entry history", () => {
    const dst = { cwd: "/boot", history: ["/boot", "/boot/stale"], histIdx: 1 };
    pointPaneAt(dst, "/current");
    expect(dst.cwd).toBe("/current");
    expect(dst.history).toEqual(["/current"]);
    expect(dst.histIdx).toBe(0);
  });
});

describe("active facade", () => {
  test("reads and writes follow the active pane", () => {
    const p = twoStates({ cwd: "/a", n: 1 }, { cwd: "/b", n: 2 });
    const f = activeFacade(() => p.activeState());
    expect(f.cwd).toBe("/a");
    f.cwd = "/a2";
    expect(p.states[0].cwd).toBe("/a2");
    expect(p.states[1].cwd).toBe("/b");
    p.toggle();
    expect(f.cwd).toBe("/b");
    expect(f.n).toBe(2);
  });

  test("methods are bound to the real target, not the facade", () => {
    const p = twoStates(
      {
        v: 10,
        read(this: { v: number }) {
          return this.v;
        },
      },
      {
        v: 20,
        read(this: { v: number }) {
          return this.v;
        },
      },
    );
    const f = activeFacade(() => p.activeState());
    expect(f.read()).toBe(10);
    p.toggle();
    expect(f.read()).toBe(20);
  });

  test("a method reference captured before a pane switch stays pane-live", () => {
    const p = twoStates(
      {
        v: 10,
        read(this: { v: number }) {
          return this.v;
        },
      },
      {
        v: 20,
        read(this: { v: number }) {
          return this.v;
        },
      },
    );
    const f = activeFacade(() => p.activeState());
    // captured once at construction-time object build (bandCtx/menu/dnd)
    const read = f.read as () => number;
    expect(read()).toBe(10);
    p.toggle();
    expect(read()).toBe(20);
  });

  test("overrides return a stable live value regardless of active pane", () => {
    const live = new Map<string, unknown>([["fixed", true]]);
    const p = twoStates({ tile: new Map<string, unknown>() }, { tile: new Map<string, unknown>() });
    const f = activeFacade(() => p.activeState(), { tile: live });
    expect(f.tile).toBe(live);
    p.toggle();
    expect(f.tile).toBe(live);
  });
});

describe("active map facade", () => {
  test("forwards all map operations to the active pane's map", () => {
    const a = new Map<string, number>([["x", 1]]);
    const b = new Map<string, number>([["y", 2]]);
    const p = twoStates(a, b);
    const f = activeMapFacade(() => p.activeState());
    expect(f.get("x")).toBe(1);
    expect(f.size).toBe(1);
    expect([...f.keys()]).toEqual(["x"]);
    f.set("z", 9);
    expect(a.get("z")).toBe(9);
    p.toggle();
    expect(f.get("y")).toBe(2);
    expect(f.has("x")).toBe(false);
    expect([...f.keys()]).toEqual(["y"]);
  });

  test("forEach and iteration see the active pane after a switch", () => {
    const p = twoStates(
      new Map([["a", 1]]),
      new Map([
        ["b", 2],
        ["c", 3],
      ]),
    );
    const f = activeMapFacade(() => p.activeState());
    const seen: string[] = [];
    f.forEach((_v, k) => {
      seen.push(k);
    });
    expect(seen).toEqual(["a"]);
    p.toggle();
    seen.length = 0;
    f.forEach((_v, k) => {
      seen.push(k);
    });
    expect(seen).toEqual(["b", "c"]);
  });
});

describe("merged map facade", () => {
  test("get/has/size/iteration/forEach span every map", () => {
    const a = new Map<string, number>([["a", 1]]);
    const b = new Map<string, number>([
      ["b", 2],
      ["c", 3],
    ]);
    const f = mergedMapFacade(() => [a, b]);
    expect(f.get("a")).toBe(1);
    expect(f.get("c")).toBe(3);
    expect(f.get("missing")).toBeUndefined();
    expect(f.has("b")).toBe(true);
    expect(f.size).toBe(3);
    expect([...f.keys()].sort()).toEqual(["a", "b", "c"]);
    const seen: string[] = [];
    f.forEach((_v, k) => {
      seen.push(k);
    });
    expect(seen.sort()).toEqual(["a", "b", "c"]);
  });

  test("writes throw instead of silently eating (the old fall-through bug)", () => {
    const a = new Map<string, number>([["a", 1]]);
    const f = mergedMapFacade(() => [a]);
    // a write used to hit a throwaway Map and appear to succeed while
    // mutating nothing — it must fail loudly
    expect(() => f.set("b", 2)).toThrow("read-only");
    expect(() => f.delete("a")).toThrow("read-only");
    expect(() => f.clear()).toThrow("read-only");
  });
});

describe("makeLeafRegistry", () => {
  const fakePanes = () => {
    let ids = ["p0"];
    const listeners: Array<() => void> = [];
    return {
      panes: {
        leafIds: () => ids,
        onTreeChange: (cb: () => void) => {
          listeners.push(cb);
        },
      },
      set: (next: string[]) => {
        ids = next;
        for (const l of listeners) l();
      },
    };
  };

  test("builds one value per leaf, disposes dropped ones, keeps survivors", () => {
    const f = fakePanes();
    const made: string[] = [];
    const disposed: string[] = [];
    const m = makeLeafRegistry(
      f.panes,
      (id) => {
        made.push(id);
        return { id };
      },
      (_v, id) => disposed.push(id),
    );
    expect(made).toEqual(["p0"]);
    expect([...m.keys()]).toEqual(["p0"]);

    f.set(["p0", "p1"]);
    expect(made).toEqual(["p0", "p1"]);
    expect([...m.keys()]).toEqual(["p0", "p1"]);

    f.set(["p1"]);
    expect(disposed).toEqual(["p0"]);
    expect([...m.keys()]).toEqual(["p1"]);
  });

  test("a throwing dispose does not stop the sweep", () => {
    const f = fakePanes();
    const m = makeLeafRegistry(
      f.panes,
      (id) => ({ id }),
      () => {
        throw new Error("boom");
      },
    );
    expect(() => f.set(["p1"])).not.toThrow();
    expect([...m.keys()]).toEqual(["p1"]);
  });
});

describe("viewModeFor (per-pane view mode)", () => {
  const isTty = () => false;
  test("returns the pane's stored mode when set", () => {
    expect(viewModeFor({ viewMode: "list" }, "grid", isTty)).toBe("list");
    expect(viewModeFor({ viewMode: "columns" }, "grid", isTty)).toBe("columns");
  });

  test("falls back to the global default when the pane stores none", () => {
    expect(viewModeFor({}, "grid", isTty)).toBe("grid");
    expect(viewModeFor({}, "list", isTty)).toBe("list");
  });

  test("tty forces list off the grid (no icon tiles on the console)", () => {
    const tty = () => true;
    expect(viewModeFor({ viewMode: "grid" }, "grid", tty)).toBe("list");
    expect(viewModeFor({}, "grid", tty)).toBe("list");
    // list and columns are both text-cell layouts and survive the console
    expect(viewModeFor({ viewMode: "list" }, "grid", tty)).toBe("list");
    expect(viewModeFor({ viewMode: "columns" }, "grid", tty)).toBe("columns");
  });
});

describe("custom plugin views in the view cycle", () => {
  const noTty = () => false;
  const views = [{ id: "a:tree" }, { id: "b:chart" }];

  test("registered views append to the core modes, in load order", () => {
    expect(viewCycle(noTty, views)).toEqual([
      "grid",
      "list",
      "columns",
      { pluginView: "a:tree" },
      { pluginView: "b:chart" },
    ]);
  });

  test("the tty console keeps core modes only (a view renderable is unknown)", () => {
    expect(viewCycle(() => true, views)).toEqual(["list", "columns"]);
  });

  test("ctrl+g order: grid -> list -> columns -> each plugin view -> grid", () => {
    const cycle = viewCycle(noTty, views);
    const state: { viewMode?: "grid" | "list" | "columns" } = { viewMode: "columns" };
    expect(nextViewSlot(cycle, currentViewSlot(state, "grid", noTty))).toEqual({ pluginView: "a:tree" });
    setPluginViewId(state, "a:tree");
    expect(currentViewSlot(state, "grid", noTty)).toEqual({ pluginView: "a:tree" });
    setPluginViewId(state, "b:chart");
    expect(nextViewSlot(cycle, currentViewSlot(state, "grid", noTty))).toBe("grid");
  });

  test("a stale plugin view id (plugin removed) restarts the cycle at grid", () => {
    const state = { viewMode: "list" as const };
    setPluginViewId(state, "gone:view");
    expect(nextViewSlot(viewCycle(noTty, []), currentViewSlot(state, "grid", noTty))).toBe("grid");
  });

  test("the selected plugin view is per pane (WeakMap keyed by the state object)", () => {
    const a = { viewMode: "grid" as const };
    const b = { viewMode: "grid" as const };
    setPluginViewId(a, "a:tree");
    expect(pluginViewIdOf(a)).toBe("a:tree");
    expect(pluginViewIdOf(b)).toBeNull();
    setPluginViewId(a, null);
    expect(pluginViewIdOf(a)).toBeNull();
  });
});
