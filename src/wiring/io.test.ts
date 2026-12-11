import { afterEach, describe, expect, jest, test } from "bun:test";
import { CliRenderEvents } from "@opentui/core";
import { wireResize } from "./io";
import type { CoreWiring } from "./core";
import type { ChromeWiring, FileopsWiring, NavWiring } from "./types";

// wireResize repave policy: an idle resize repaves after the debounce; one
// arriving mid-gesture (busy) must defer with ONE timer that re-checks busy on
// every fire instead of repaving under the cursor or stacking timers.

describe("wireResize busy deferral", () => {
  let resize: (() => void) | null = null;
  let busy = false;
  let renders = 0;
  let resets = 0;

  const wire = (): void => {
    wireResize({
      core: { slots: { resetIconQueue: () => void resets++ } } as unknown as CoreWiring,
      nav: { renderAll: () => void renders++ } as unknown as NavWiring,
      chrome: {
        repositionToasts: () => {},
        renderer: {
          on: (event: unknown, cb: () => void) => {
            if (event === CliRenderEvents.RESIZE) resize = cb;
          },
        },
      } as unknown as ChromeWiring,
      fileops: { terminal: { isOpen: () => false, sync: () => {} } } as unknown as FileopsWiring,
      busy: () => busy,
    });
  };

  afterEach(() => {
    jest.useRealTimers();
    resize = null;
    busy = false;
    renders = 0;
    resets = 0;
  });

  test("idle resize repaves after the debounce", () => {
    jest.useFakeTimers();
    wire();
    resize!();
    jest.advanceTimersByTime(149);
    expect(renders).toBe(0);
    jest.advanceTimersByTime(1);
    expect(renders).toBe(1);
    expect(resets).toBe(1);
  });

  test("a busy gesture keeps deferring past 250ms until it settles", () => {
    jest.useFakeTimers();
    wire();
    busy = true;
    resize!();
    jest.advanceTimersByTime(150); // debounce fires -> defer
    expect(renders).toBe(0);
    jest.advanceTimersByTime(250); // still busy -> reschedule, no repave
    expect(renders).toBe(0);
    jest.advanceTimersByTime(250);
    expect(renders).toBe(0);
    busy = false;
    jest.advanceTimersByTime(250);
    expect(renders).toBe(1);
  });

  test("repeated resize bursts while busy share one timer (no stacked repaves)", () => {
    jest.useFakeTimers();
    wire();
    busy = true;
    resize!();
    jest.advanceTimersByTime(150); // defer timer armed
    resize!();
    jest.advanceTimersByTime(150); // second debounce fire must not stack a timer
    busy = false;
    jest.advanceTimersByTime(250);
    expect(renders).toBe(1);
    jest.advanceTimersByTime(1000);
    expect(renders).toBe(1); // nothing left pending
  });
});
