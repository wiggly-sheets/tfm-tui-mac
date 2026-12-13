import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { awaitStarredWrites, readStarredList, writeStarredList } from "./recent";
import { setStarred, type StarExec } from "./starred";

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
});
