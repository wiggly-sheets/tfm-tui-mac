import { beforeAll, afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  awaitRecentXbelWrites,
  awaitStarredWrites,
  readRecentXbel,
  readStarredList,
  recentListingGen,
  starredRegistryAdd,
  starredRegistryRemove,
  upsertRecentXbel,
  writeStarredList,
} from "./recent";

// xbelPath()/starredListPath() are computed per call from XDG env, so each
// test redirects both homes into a throwaway fixture dir.
const DATA = path.join(os.tmpdir(), `tfm-recent-test-${process.pid}/data`);
const STATE = path.join(os.tmpdir(), `tfm-recent-test-${process.pid}/state`);
let oldData: string | undefined;
let oldState: string | undefined;

beforeAll(() => {
  oldData = process.env.XDG_DATA_HOME;
  oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_DATA_HOME = DATA;
  process.env.XDG_STATE_HOME = STATE;
  mkdirSync(DATA, { recursive: true });
  mkdirSync(STATE, { recursive: true });
});

afterAll(() => {
  if (oldData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = oldData;
  if (oldState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = oldState;
});

const XBEL = path.join(DATA, "recently-used.xbel");

const writeXbel = (body: string) =>
  writeFileSync(XBEL, `<?xml version="1.0" encoding="UTF-8"?>\n<xbel version="1.0">\n${body}\n</xbel>\n`, "utf8");

describe("readRecentXbel", () => {
  test("missing file yields empty list", () => {
    expect(readRecentXbel("linux")).toEqual([]);
  });

  test("extracts file:// bookmarks newest-first, deduped, dropping foreign schemes", () => {
    writeXbel(`  <bookmark href="file:///a.txt" added="2026-01-01T00:00:00Z" modified="2026-01-03T00:00:00Z" visited="2026-01-01T00:00:00Z"/>
  <bookmark href="http://example.com" added="2026-01-02T00:00:00Z" modified="2026-01-04T00:00:00Z" visited="2026-01-02T00:00:00Z"/>
  <bookmark href="https://example.com/remote.txt" added="2026-01-02T00:00:00Z" modified="2026-01-05T00:00:00Z" visited="2026-01-02T00:00:00Z"/>
  <bookmark href="file:///b%20c.txt" added="2026-01-02T00:00:00Z" modified="2026-01-02T00:00:00Z" visited="2026-01-02T00:00:00Z"/>
  <bookmark href="file:///a.txt" added="2026-01-01T00:00:00Z" modified="2026-01-01T00:00:00Z" visited="2026-01-01T00:00:00Z"/>`);
    const items = readRecentXbel("linux");
    expect(items.map((i) => i.path)).toEqual(["/a.txt", "/b c.txt"]);
    expect(items[0]!.modified).toBe(Date.parse("2026-01-03T00:00:00Z"));
    expect(items[1]!.modified).toBe(Date.parse("2026-01-02T00:00:00Z"));
  });

  test("unparseable timestamps fall back to 0 and sort last", () => {
    writeXbel(`  <bookmark href="file:///x.txt" added="x" modified="garbage" visited="x"/>
  <bookmark href="file:///y.txt" added="x" modified="2026-01-01T00:00:00Z" visited="x"/>`);
    const items = readRecentXbel("linux");
    expect(items[0]!.path).toBe("/y.txt");
    expect(items[1]!.path).toBe("/x.txt");
    expect(items[1]!.modified).toBe(0);
  });
});

describe("upsertRecentXbel", () => {
  test("creates a valid document with tfm application metadata when none existed", async () => {
    await upsertRecentXbel(["/home/clark/new doc.txt"]);
    const xml = readFileSync(XBEL, "utf8");
    expect(xml).toContain('href="file:///home/clark/new%20doc.txt"');
    expect(xml).toContain('name="tfm"');
    expect(xml).toContain('exec="&apos;tfm&apos;"');
    expect(xml.trimEnd().endsWith("</xbel>")).toBe(true);
  });

  test("re-adding bumps count and moves to end, preserving other entries", async () => {
    writeXbel(`  <bookmark href="file:///kept.txt" added="2026-01-01T00:00:00Z" modified="2026-01-01T00:00:00Z" visited="2026-01-01T00:00:00Z">
    <info><metadata owner="http://freedesktop.org"><bookmark:applications><bookmark:application name="tfm" exec="&apos;tfm&apos;" modified="2026-01-01T00:00:00Z" count="2"/></bookmark:applications></metadata></info>
  </bookmark>`);
    await upsertRecentXbel(["/kept.txt"]);
    const xml = readFileSync(XBEL, "utf8");
    expect((xml.match(/file:\/\/\/kept\.txt/g) ?? []).length).toBe(1);
    expect(xml).toContain('count="3"');
    expect(xml).toContain('href="file:///kept.txt" added=');
  });

  test("re-adding matches a literal-+ href by decoded path (count carries over)", async () => {
    writeXbel(`  <bookmark href="file:///tmp/a+b.txt" added="2026-01-01T00:00:00Z" modified="2026-01-01T00:00:00Z" visited="2026-01-01T00:00:00Z">
    <info><metadata owner="http://freedesktop.org"><bookmark:applications><bookmark:application name="tfm" exec="&apos;tfm&apos;" modified="2026-01-01T00:00:00Z" count="7"/></bookmark:applications></metadata></info>
  </bookmark>`);
    await upsertRecentXbel(["/tmp/a+b.txt"]);
    const xml = readFileSync(XBEL, "utf8");
    expect((xml.match(/<bookmark /g) ?? []).length).toBe(1);
    expect(xml).toContain('count="8"');
    expect(xml).not.toContain('count="7"');
    expect(xml).toContain('href="file:///tmp/a%2Bb.txt"');
    expect(xml).not.toContain('href="file:///tmp/a+b.txt"');
  });

  test("overlapping upserts both survive (serialized read-modify-write)", async () => {
    writeXbel(`  <bookmark href="file:///kept.txt" added="2026-01-01T00:00:00Z" modified="2026-01-01T00:00:00Z" visited="2026-01-01T00:00:00Z">
    <info><metadata owner="http://freedesktop.org"><bookmark:applications><bookmark:application name="tfm" exec="&apos;tfm&apos;" modified="2026-01-01T00:00:00Z" count="1"/></bookmark:applications></metadata></info>
  </bookmark>`);
    const before = recentListingGen();
    // same-tick fire-and-forget calls (the recent-open flush shape): without
    // serialization both read the same XML and the last write silently
    // drops the first batch
    void upsertRecentXbel(["/tmp/overlap-a.txt"]);
    void upsertRecentXbel(["/tmp/overlap-b.txt"]);
    await awaitRecentXbelWrites();
    const xml = readFileSync(XBEL, "utf8");
    expect(xml).toContain("file:///kept.txt");
    expect(xml).toContain("file:///tmp/overlap-a.txt");
    expect(xml).toContain("file:///tmp/overlap-b.txt");
    expect(recentListingGen()).toBe(before + 2);
  });

  test("caps the document at 500 entries", async () => {
    const many = Array.from({ length: 510 }, (_, i) => `/tmp/f-${i}.txt`);
    await upsertRecentXbel(many);
    const xml = readFileSync(XBEL, "utf8");
    expect((xml.match(/<bookmark /g) ?? []).length).toBe(500);
  });

  test("creates a missing $XDG_DATA_HOME parent on a fresh profile", async () => {
    const prev = process.env.XDG_DATA_HOME;
    const fresh = path.join(DATA, "fresh", "nested");
    process.env.XDG_DATA_HOME = fresh;
    const file = path.join(fresh, "recently-used.xbel");
    try {
      expect(existsSync(fresh)).toBe(false);
      await upsertRecentXbel(["/tmp/one.txt"]);
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, "utf8")).toContain("file:///tmp/one.txt");
    } finally {
      process.env.XDG_DATA_HOME = prev;
    }
  });
});

describe("starred registry", () => {
  test("missing file yields empty list", () => {
    expect(readStarredList()).toEqual([]);
  });

  test("round-trips and dedupes", async () => {
    await writeStarredList(["/a", "/b"]);
    await writeStarredList([...readStarredList(), "/b", "/c"]);
    expect(readStarredList()).toEqual(["/a", "/b", "/c"]);
  });

  // chmod-based unwritable setups never deny writes to root, so skip there
  test.skipIf(process.getuid?.() === 0)(
    "writeStarredList resolves true on success, false (never throws) when unwritable",
    async () => {
      expect(await writeStarredList(["/seed"])).toBe(true);
      const base = path.join(os.tmpdir(), `tfm-recent-unwritable-${process.pid}`);
      const prev = process.env.XDG_STATE_HOME;
      mkdirSync(path.join(base, "tfm"), { recursive: true });
      rmSync(path.join(base, "tfm", "starred.list"), { force: true });
      chmodSync(path.join(base, "tfm"), 0o500);
      process.env.XDG_STATE_HOME = base;
      try {
        expect(await writeStarredList(["/x"])).toBe(false);
        expect(await starredRegistryAdd("/x")).toBe(false);
        expect(await starredRegistryRemove("/x")).toBe(false);
        await awaitStarredWrites();
        void prev;
      } finally {
        chmodSync(path.join(base, "tfm"), 0o700);
        if (prev === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prev;
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  test("same-tick adds all survive (serialized read-modify-write)", async () => {
    await awaitStarredWrites();
    await writeStarredList([]);
    starredRegistryAdd("/one");
    starredRegistryAdd("/two");
    starredRegistryAdd("/three");
    await awaitStarredWrites();
    expect(readStarredList()).toEqual(["/one", "/two", "/three"]);
  });

  test("same-tick add/remove commute in call order", async () => {
    await awaitStarredWrites();
    await writeStarredList(["/x"]);
    starredRegistryAdd("/y");
    starredRegistryRemove("/x");
    starredRegistryAdd("/z");
    starredRegistryRemove("/y");
    await awaitStarredWrites();
    expect(readStarredList()).toEqual(["/z"]);
  });
});

describe("darwin Spotlight supplement", () => {
  test("readDarwinRecent caps, absolutizes and existence-checks", async () => {
    const { readDarwinRecent } = await import("./recent");
    const out = readDarwinRecent(
      () => "/tmp\nrelative/x\n\n/tmp\n",
      (p) => p === "/tmp",
      10,
    );
    expect(out).toEqual([{ path: "/tmp", modified: 0 }]);
    expect(
      readDarwinRecent(() => {
        throw new Error("spotlight off");
      }),
    ).toEqual([]);
  });
});
