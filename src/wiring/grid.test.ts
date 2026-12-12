// --- Regression test for the pane-background drop filter: sameness is judged
// per dragged item against the destination pane's cwd, never against the
// active/source pane's cwd. Split panes commonly share a cwd, so the old
// dest === active-cwd check discarded search/columns drags whose items live
// outside that cwd behind a false "Already here" toast. ---
import { describe, expect, test } from "bun:test";
import { itemsToMoveInto } from "./grid";

const item = (p: string) => ({ path: p, isDir: false });

describe("itemsToMoveInto", () => {
  test("keeps an item from outside dest even when dest matches the source pane cwd string", () => {
    // dest is the inactive pane's cwd; the dragged search result lives in a
    // third directory. The source pane cwd is irrelevant to the filter.
    const outside = item("/elsewhere/result.txt");
    expect(itemsToMoveInto("/work", [outside])).toEqual([outside]);
  });

  test("excludes items already living directly in dest", () => {
    expect(itemsToMoveInto("/work", [item("/work/a.txt"), item("/work/b.txt")])).toEqual([]);
  });

  test("mixed drag keeps only the items that are not already in dest", () => {
    const here = item("/work/a.txt");
    const there = item("/other/b.txt");
    expect(itemsToMoveInto("/work", [here, there])).toEqual([there]);
  });

  test("excludes the destination folder itself, trailing slash included", () => {
    const self = { path: "/work", isDir: true };
    expect(itemsToMoveInto("/work", [self])).toEqual([]);
    expect(itemsToMoveInto("/work/", [self])).toEqual([]);
  });

  test("resolves non-canonical spellings before comparing", () => {
    expect(itemsToMoveInto("/work/", [item("/work/sub/../a.txt")])).toEqual([]);
  });

  test("keeps a file in a subdirectory of dest (it still has to move up)", () => {
    const nested = item("/work/sub/a.txt");
    expect(itemsToMoveInto("/work", [nested])).toEqual([nested]);
  });

  test("root destination contains its direct children", () => {
    expect(itemsToMoveInto("/", [item("/a.txt")])).toEqual([]);
  });
});
