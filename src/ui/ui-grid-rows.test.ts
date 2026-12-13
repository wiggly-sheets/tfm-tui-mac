import { describe, expect, test } from "bun:test";
import type { Entry } from "../fs/listing";
import { entrySigParts, entryStructParts, thumbStatsChanged } from "./ui-grid-rows";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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

describe("entrySigParts link blindness", () => {
  const setup = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-sig-"));
    const a = path.join(dir, "target-a.png");
    const b = path.join(dir, "target-b.png");
    writeFileSync(a, "aaaa");
    writeFileSync(b, "bbbbbb");
    const linkPath = path.join(dir, "a.png");
    symlinkSync(a, linkPath);
    const keyFor = (e: Entry): string => e.abs ?? path.join(dir, e.name);
    const linkEntry = (): Entry => ({ name: "a.png", isDir: false, size: 4, mtimeMs: 42, isLink: true });
    return { dir, a, b, linkPath, keyFor, linkEntry };
  };

  test("identical listing keeps identical sig parts (early-out preserved)", () => {
    const { keyFor, linkEntry } = setup();
    expect(entrySigParts([linkEntry()], keyFor)).toEqual(entrySigParts([linkEntry()], keyFor));
  });

  test("link retarget changes sig parts even with identical entry stats", () => {
    const { linkPath, b, keyFor, linkEntry } = setup();
    const before = entrySigParts([linkEntry()], keyFor);
    unlinkSync(linkPath);
    symlinkSync(b, linkPath);
    expect(entrySigParts([linkEntry()], keyFor)).not.toEqual(before);
  });

  test("eligible-link target mtime edit changes sig parts", () => {
    const { a, keyFor, linkEntry } = setup();
    const before = entrySigParts([linkEntry()], keyFor);
    const later = new Date(Date.now() + 60_000);
    utimesSync(a, later, later);
    expect(entrySigParts([linkEntry()], keyFor)).not.toEqual(before);
  });

  test("non-eligible link target mtime edit does not change sig parts (readlink only)", () => {
    const { dir, a, keyFor } = setup();
    const txtEntry: Entry = {
      name: "note.txt",
      isDir: false,
      size: 4,
      mtimeMs: 42,
      isLink: true,
      abs: path.join(dir, "a.png"),
    };
    const before = entrySigParts([txtEntry], keyFor);
    const later = new Date(Date.now() + 120_000);
    utimesSync(a, later, later);
    expect(entrySigParts([txtEntry], keyFor)).toEqual(before);
  });

  test("link target flipping file->dir at the same path changes sig parts (non-thumb-eligible)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-sig-flip-"));
    const target = path.join(dir, "flip-target");
    writeFileSync(target, "aaaa");
    const linkPath = path.join(dir, "note.txt");
    symlinkSync(target, linkPath);
    const keyFor = (e: Entry): string => e.abs ?? path.join(dir, e.name);
    // entry object intentionally unchanged (isDir stays false): the sig must
    // follow-stat the target itself, not trust a possibly stale Entry.isDir
    const entry: Entry = { name: "note.txt", isDir: false, size: 4, mtimeMs: 42, isLink: true, abs: linkPath };
    const before = entrySigParts([entry], keyFor);
    expect(entrySigParts([entry], keyFor)).toEqual(before);
    rmSync(target);
    mkdirSync(target);
    expect(entrySigParts([entry], keyFor)).not.toEqual(before);
    // flipping back to a file restores the exact parts (bit, not mtime noise)
    rmSync(target, { recursive: true });
    writeFileSync(target, "aaaa");
    expect(entrySigParts([entry], keyFor)).toEqual(before);
  });

  test("non-link parts keep the plain name/size/mtime format", () => {
    const { keyFor } = setup();
    expect(entrySigParts([{ name: "x.txt", isDir: false, size: 7, mtimeMs: 9 }], keyFor)).toEqual([
      "x.txt\u00007\u00009",
    ]);
  });
});

describe("entryStructParts link target", () => {
  const setup = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-struct-"));
    const a = path.join(dir, "target-a.txt");
    const b = path.join(dir, "target-b.txt");
    writeFileSync(a, "aaaa");
    writeFileSync(b, "bbbb");
    const linkPath = path.join(dir, "note.txt");
    symlinkSync(a, linkPath);
    const keyFor = (e: Entry): string => e.abs ?? path.join(dir, e.name);
    const linkEntry = (): Entry => ({ name: "note.txt", isDir: false, size: 4, mtimeMs: 42, isLink: true });
    return { linkPath, b, keyFor, linkEntry };
  };

  test("identical listing keeps identical struct parts", () => {
    const { keyFor, linkEntry } = setup();
    expect(entryStructParts([linkEntry()], keyFor)).toEqual(entryStructParts([linkEntry()], keyFor));
  });

  test("link retarget changes struct parts (label rebuilds, no stats fast path)", () => {
    const { linkPath, b, keyFor, linkEntry } = setup();
    const before = entryStructParts([linkEntry()], keyFor);
    unlinkSync(linkPath);
    symlinkSync(b, linkPath);
    expect(entryStructParts([linkEntry()], keyFor)).not.toEqual(before);
  });

  test("non-link parts keep the plain name/isDir format", () => {
    const { keyFor } = setup();
    expect(entryStructParts([{ name: "x.txt", isDir: false }], keyFor)).toEqual(["x.txt\u00000"]);
    expect(entryStructParts([{ name: "d", isDir: true }], keyFor)).toEqual(["d\u00001"]);
  });
});
