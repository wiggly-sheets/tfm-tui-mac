import { describe, expect, test } from "bun:test";
import type { Entry } from "../fs/listing";
import { thumbStatsChanged } from "./ui-grid-rows";

// Listing stats are lstat link-own (src/fs/listing.ts fillStatsInto), so a
// symlink retargeted at different image bytes changes neither size nor
// mtimeMs. The fast path in ui-grid must still force a rebuild for an
// eligible link, or the drain probe (which follow-stats the target) never
// re-runs and the stale thumbnail survives.
const img = (over: Partial<Entry> = {}): Entry => ({
  name: "a.png",
  isDir: false,
  size: 100,
  mtimeMs: 42,
  ...over,
});

describe("thumbStatsChanged link gate", () => {
  test("identical eligible link entries force a rebuild (target edit is invisible to lstat)", () => {
    const prev = [img({ isLink: true })];
    const next = [img({ isLink: true })];
    expect(thumbStatsChanged(prev, next)).toBe(true);
  });

  test("identical eligible non-link entries take the fast path", () => {
    expect(thumbStatsChanged([img()], [img()])).toBe(false);
  });

  test("a non-eligible link does not force a rebuild", () => {
    const prev = [img({ isLink: true, size: 0 })];
    const next = [img({ isLink: true, size: 0 })];
    expect(thumbStatsChanged(prev, next)).toBe(false);
    const txtPrev: Entry[] = [{ name: "a.txt", isDir: false, isLink: true, size: 5, mtimeMs: 1 }];
    const txtNext: Entry[] = [{ name: "a.txt", isDir: false, isLink: true, size: 5, mtimeMs: 1 }];
    expect(thumbStatsChanged(txtPrev, txtNext)).toBe(false);
  });

  test("link on either side of an eligible pair forces a rebuild", () => {
    expect(thumbStatsChanged([img({ isLink: true })], [img()])).toBe(true);
    expect(thumbStatsChanged([img()], [img({ isLink: true })])).toBe(true);
  });

  test("unchanged guards: null prev and length drift never claim a stats change", () => {
    expect(thumbStatsChanged(null, [img({ isLink: true })])).toBe(false);
    expect(
      thumbStatsChanged([img({ isLink: true })], [img({ isLink: true }), img({ name: "b.png", isLink: true })]),
    ).toBe(false);
  });
});
