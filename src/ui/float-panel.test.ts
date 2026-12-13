import { describe, expect, test } from "bun:test";
import type { Theme } from "../config/config";
import type { NodeLike } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";
import { makeFloatPanel } from "./float-panel";
import { makeFloats } from "./floats";

const fakeNode = (over: Partial<NodeLike> = {}): NodeLike => ({
  x: 0,
  y: 0,
  screenX: 0,
  screenY: 0,
  add: () => null,
  remove: () => {},
  getChildren: () => [],
  destroy: () => {},
  insertBefore: () => null,
  focus: () => {},
  blur: () => {},
  ...over,
});

describe("makeFloatPanel mount failure", () => {
  test("a throwing mount rolls back registration, scrim, pointer and onClose, then rethrows", () => {
    const scrimStates: boolean[] = [];
    const floats = makeFloats({ onModalChange: (open) => scrimStates.push(open) });
    const pointers: PointerStyle[] = [];
    const removed: unknown[] = [];
    const state = { closes: 0, mounts: 0 };
    const mountError = new Error("native allocation failed");
    const parent = fakeNode({
      remove: (child) => {
        removed.push(child);
      },
    });
    const scrim = fakeNode({ id: "test-scrim", parent });
    const panel = makeFloatPanel<void, string>(
      {
        floats,
        byId: (id) => (id === "test-scrim" ? scrim : null),
        uiStyle: () => "solid",
        colors: () => ({ sidebarBg: "#000000" }) as unknown as Theme,
        setPointer: (style) => pointers.push(style),
      },
      {
        kind: "prompt",
        id: "test-scrim",
        pointer: "text",
        mount: () => {
          state.mounts++;
          if (state.mounts === 1) throw mountError;
          return "mounted";
        },
        onClose: () => {
          state.closes++;
        },
      },
    );

    let caught: unknown;
    try {
      panel.open();
    } catch (err) {
      caught = err;
    }

    // the caller sees the original mount failure
    expect(caught).toBe(mountError);
    // no invisible modal stays registered: layer gone, scrim restored off
    expect(panel.isOpen()).toBe(false);
    expect(floats.top()).toBeNull();
    expect(floats.isOpen("prompt")).toBe(false);
    expect(floats.hasModal()).toBe(false);
    expect(scrimStates).toEqual([true, false]);
    // the partially built panel is torn down and the pointer restored
    expect(removed).toEqual([scrim]);
    expect(pointers).toEqual(["text", "default"]);
    // pending settles ran exactly once for the failed open
    expect(state.closes).toBe(1);

    // a later open still works: opened was reset, not wedged
    expect(panel.open()).toBe("mounted");
    expect(panel.isOpen()).toBe(true);
    expect(floats.top()).toBe("prompt");
    panel.close();
    expect(panel.isOpen()).toBe(false);
    expect(state.closes).toBe(2);
  });
});
