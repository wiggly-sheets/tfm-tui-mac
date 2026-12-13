import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitStarredWrites, readStarredList, writeStarredList } from "./recent";
import { adoptExternalStar, setStarred, type StarExec } from "./starred";

// setStarred is honest about the platform write: the registry moves with
// the toggle ONLY when the platform surface (gio metadata / Finder tag)
// lands too. A rejected platform exec rolls the registry back to its
// pre-toggle state and reports false; the darwin no-CLI case is the one
// designed exception (registry is the source of truth there → true).
const STATE = path.join(os.tmpdir(), `tfm-starred-test-${process.pid}/state`);
let oldState: string | undefined;

beforeAll(() => {
  oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = STATE;
  mkdirSync(STATE, { recursive: true });
});

afterAll(() => {
  if (oldState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = oldState;
  rmSync(path.dirname(STATE), { recursive: true, force: true });
});

const seed = async (paths: string[]): Promise<void> => {
  await writeStarredList(paths);
  await awaitStarredWrites();
};
const registry = async (): Promise<string[]> => {
  await awaitStarredWrites();
  return readStarredList();
};
let unwritableSeq = 0;
const withUnwritableRegistry = async (seedPaths: string[], fn: () => Promise<void>): Promise<void> => {
  const base = path.join(os.tmpdir(), `tfm-starred-unwritable-${process.pid}-${unwritableSeq++}`);
  const tfmDir = path.join(base, "tfm");
  mkdirSync(tfmDir, { recursive: true });
  writeFileSync(path.join(tfmDir, "starred.list"), `${seedPaths.join("\n")}\n`);
  const prev = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = base;
  // dir 0500 blocks creating the file; file 0400 blocks truncating the seed
  // (overwriting an existing writable file needs no directory write bit)
  chmodSync(path.join(tfmDir, "starred.list"), 0o400);
  chmodSync(tfmDir, 0o500);
  try {
    await fn();
  } finally {
    chmodSync(path.join(tfmDir, "starred.list"), 0o600);
    chmodSync(tfmDir, 0o700);
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
    rmSync(base, { recursive: true, force: true });
  }
};

const okExec: StarExec = async () => ({ stdout: "" });
const failExec: StarExec = async () => {
  throw new Error("platform exec failed");
};

describe("setStarred platform honesty", () => {
  test("linux: rejected gio exec rolls a star back and reports false", async () => {
    await seed([]);
    const ok = await setStarred({ exec: failExec, platform: "linux" }, "/x/a.txt", true);
    expect(ok).toBe(false);
    expect(await registry()).toEqual([]);
  });

  test("linux: rejected gio exec rolls an unstar back and reports false", async () => {
    await seed(["/x/a.txt"]);
    const ok = await setStarred({ exec: failExec, platform: "linux" }, "/x/a.txt", false);
    expect(ok).toBe(false);
    expect(await registry()).toEqual(["/x/a.txt"]);
  });

  test("linux: landed gio exec reports true and the registry moves", async () => {
    await seed([]);
    expect(await setStarred({ exec: okExec, platform: "linux" }, "/x/a.txt", true)).toBe(true);
    expect(await registry()).toEqual(["/x/a.txt"]);
    expect(await setStarred({ exec: okExec, platform: "linux" }, "/x/a.txt", false)).toBe(true);
    expect(await registry()).toEqual([]);
  });

  test("darwin without the tag CLI: registry is truth, reports true, never spawns", async () => {
    await seed([]);
    let calls = 0;
    const exec: StarExec = async () => {
      calls++;
      return { stdout: "" };
    };
    const ok = await setStarred({ exec, platform: "darwin", which: () => null }, "/x/a.txt", true);
    expect(ok).toBe(true);
    expect(calls).toBe(0);
    expect(await registry()).toEqual(["/x/a.txt"]);
  });

  test("darwin: rejected tag exec rolls back and reports false", async () => {
    await seed([]);
    const ok = await setStarred(
      { exec: failExec, platform: "darwin", which: () => "/opt/homebrew/bin/tag" },
      "/x/a.txt",
      true,
    );
    expect(ok).toBe(false);
    expect(await registry()).toEqual([]);
  });

  test("darwin: landed tag exec reports true and the registry moves", async () => {
    await seed(["/x/a.txt"]);
    const ok = await setStarred(
      { exec: okExec, platform: "darwin", which: () => "/opt/homebrew/bin/tag" },
      "/x/a.txt",
      false,
    );
    expect(ok).toBe(true);
    expect(await registry()).toEqual([]);
  });

  // chmod-based unwritable setups never deny writes to root, so skip there
  test.skipIf(process.getuid?.() === 0)(
    "unwritable registry + platform success reports false, registry unchanged, platform rolled back",
    async () => {
      await withUnwritableRegistry(["/keep"], async () => {
        const calls: string[][] = [];
        const exec: StarExec = async (_bin, args) => {
          calls.push([...args]);
          return { stdout: "" };
        };
        const ok = await setStarred(
          { exec, platform: "darwin", which: () => "/opt/homebrew/bin/tag" },
          "/x/a.txt",
          true,
        );
        expect(ok).toBe(false);
        expect(readStarredList()).toEqual(["/keep"]);
        // platform write landed, then the opposite syncStarTag rolled it back
        expect(calls).toEqual([
          ["-a", "Starred", "/x/a.txt"],
          ["-r", "Starred", "/x/a.txt"],
        ]);
      });
      await seed([]);
    },
  );
});

describe("adoptExternalStar registry honesty", () => {
  const gioStarredExec: StarExec = async () => ({ stdout: "metadata::starred: true\n" });

  test("found star joins the registry and resolves true when the write lands", async () => {
    await seed([]);
    expect(await adoptExternalStar({ exec: gioStarredExec, platform: "linux" }, "/x/a.txt", () => false)).toBe(true);
    expect(await registry()).toEqual(["/x/a.txt"]);
  });

  test.skipIf(process.getuid?.() === 0)(
    "unwritable registry resolves false and leaves the registry unchanged",
    async () => {
      await withUnwritableRegistry(["/keep"], async () => {
        expect(await adoptExternalStar({ exec: gioStarredExec, platform: "linux" }, "/x/a.txt", () => false)).toBe(
          false,
        );
        expect(readStarredList()).toEqual(["/keep"]);
      });
      await seed([]);
    },
  );
});
