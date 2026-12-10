import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readArchiveEntries } from "./archive-read";

// Minimal ustar writer: 512-byte header (name + octal size + regular-file
// typeflag) followed by the zero-padded data blocks and the end-of-archive
// marker. Enough for the preview's header walk.
const tarHeader = (name: string, size: number): Uint8Array => {
  const h = new Uint8Array(512);
  h.set(Buffer.from(name, "utf8"), 0);
  h.set(Buffer.from(`${size.toString(8).padStart(11, "0")}\0`, "latin1"), 124);
  h[156] = 0x30; // '0' = regular file
  return h;
};

const tarBytes = (entries: Array<[name: string, size: number]>): Buffer => {
  const blocks: Uint8Array[] = [];
  for (const [name, size] of entries) {
    blocks.push(tarHeader(name, size));
    if (size > 0) blocks.push(new Uint8Array(Math.ceil(size / 512) * 512));
  }
  blocks.push(new Uint8Array(1024)); // two zero blocks terminate the archive
  return Buffer.concat(blocks);
};

const FROZEN = 1700000000; // integer seconds → exact mtimeMs

describe("readArchiveEntries", () => {
  test("lists tar members (name + size) and keeps the two-block terminator out", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-ar-"));
    try {
      const f = path.join(dir, "a.tar");
      writeFileSync(f, tarBytes([["one.txt", 3]]));
      const entries = await readArchiveEntries(f);
      expect(entries?.map((e) => e.name)).toEqual(["one.txt"]);
      expect(entries?.[0]?.size).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reuses the listing while path/mtime/size are unchanged", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-ar-cache-"));
    try {
      const f = path.join(dir, "c.tar");
      writeFileSync(f, tarBytes([["one.txt", 3]]));
      utimesSync(f, FROZEN, FROZEN);
      const first = await readArchiveEntries(f);
      expect(first?.map((e) => e.name)).toEqual(["one.txt"]);

      // same size (one member either way), same frozen mtime, different bytes:
      // a re-read would see two.txt, the cache must serve the old listing
      writeFileSync(f, tarBytes([["two.txt", 3]]));
      utimesSync(f, FROZEN, FROZEN);
      const cached = await readArchiveEntries(f);
      expect(cached?.map((e) => e.name)).toEqual(["one.txt"]);

      // a moved mtime invalidates (an edited container re-reads once)
      utimesSync(f, FROZEN + 5, FROZEN + 5);
      const fresh = await readArchiveEntries(f);
      expect(fresh?.map((e) => e.name)).toEqual(["two.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("corrupt tar yields null, truncated tar lists the entries completed before the cut", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-ar-corrupt-"));
    try {
      // one.txt's data block is cut away: no complete entry -> null, so the
      // preview paints the generic card instead of a blank listing
      const bad = path.join(dir, "bad.tar");
      writeFileSync(bad, tarBytes([["one.txt", 3]]).slice(0, 600));
      expect(await readArchiveEntries(bad)).toBeNull();

      // one.txt completes at byte 1024; the cut lands inside two.txt's header
      const cut = path.join(dir, "cut.tar");
      writeFileSync(
        cut,
        tarBytes([
          ["one.txt", 3],
          ["two.txt", 3],
        ]).slice(0, 1024 + 100),
      );
      expect((await readArchiveEntries(cut))?.map((e) => e.name)).toEqual(["one.txt"]);

      // a valid empty tar (zero blocks only) is [], not null
      const empty = path.join(dir, "empty.tar");
      writeFileSync(empty, tarBytes([]));
      expect(await readArchiveEntries(empty)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the row limit reaches the reader", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-ar-limit-"));
    try {
      const f = path.join(dir, "many.tar");
      writeFileSync(
        f,
        tarBytes([
          ["a.txt", 1],
          ["b.txt", 1],
          ["c.txt", 1],
        ]),
      );
      expect((await readArchiveEntries(f, "tar", 2))?.map((e) => e.name)).toEqual(["a.txt", "b.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("non-archives and missing files yield null", async () => {
    expect(await readArchiveEntries("/nonexistent/definitely-not.tar")).toBeNull();
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-ar-none-"));
    try {
      const f = path.join(dir, "plain.txt");
      writeFileSync(f, "hello");
      expect(await readArchiveEntries(f)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
