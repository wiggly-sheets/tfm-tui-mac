import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Box, Text } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { makeRename, tileLabelFor, uniqueUntitledName, type RenameCtx } from "./ui-rename";
import * as fsutil from "../fs/fsutil";

// mkdtemp only creates the last segment — the parent must be a dir that
// exists everywhere (CI runners choke on a hardcoded /tmp/opencode)
const mktmp = (prefix: string): string => mkdtempSync(path.join(os.tmpdir(), prefix));
const dir = mktmp("tfm-rename-");
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("uniqueUntitledName", () => {
  test("base name is free -> returned as-is", () => {
    expect(uniqueUntitledName(dir, "Untitled folder")).toBe("Untitled folder");
  });

  test("collision bumps to 'Untitled folder 2', ' 3'… keeping the space in the stem", () => {
    mkdirSync(path.join(dir, "Untitled folder"));
    expect(uniqueUntitledName(dir, "Untitled folder")).toBe("Untitled folder 2");
    mkdirSync(path.join(dir, "Untitled folder 2"));
    expect(uniqueUntitledName(dir, "Untitled folder")).toBe("Untitled folder 3");
  });

  test("extension split: 'Untitled 2.txt', not 'Untitled.txt 2'", () => {
    writeFileSync(path.join(dir, "Untitled.txt"), "");
    expect(uniqueUntitledName(dir, "Untitled.txt")).toBe("Untitled 2.txt");
    writeFileSync(path.join(dir, "Untitled 2.txt"), "");
    expect(uniqueUntitledName(dir, "Untitled.txt")).toBe("Untitled 3.txt");
  });

  test("dangling symlink counts as occupied, not free", () => {
    const d = mktmp("tfm-rename-dangling-");
    try {
      const outside = path.join(d, "no-such-target");
      symlinkSync(outside, path.join(d, "Untitled.txt"));
      expect(uniqueUntitledName(d, "Untitled.txt")).toBe("Untitled 2.txt");
      expect(existsSync(outside)).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("dotfile names never split the leading dot", () => {
    writeFileSync(path.join(dir, ".tmp"), "");
    expect(uniqueUntitledName(dir, ".tmp")).toBe(".tmp 2");
  });
});

describe("tileLabelFor", () => {
  test("fits inside maxW-2 untouched", () => {
    expect(tileLabelFor("notes.txt", 20)).toBe("notes.txt");
  });

  test("long names truncate to maxW-5 chars + ellipsis", () => {
    const out = tileLabelFor("a-very-long-filename-indeed.txt", 20);
    expect(out.length).toBe(16); // 15 chars + "…"
    expect(out.endsWith("…")).toBe(true);
  });

  test("boundary: exactly maxW-2 fits, maxW-1 truncates", () => {
    expect(tileLabelFor("x".repeat(18), 20)).toBe("x".repeat(18));
    expect(tileLabelFor("x".repeat(19), 20).length).toBe(16);
  });
});

// --- makeRename under the real renderer: pins the list-row label restore
// position and the single-batch create flow ---

describe("makeRename (renderer)", () => {
  let t: TestRendererSetup;
  let dir: string;
  let calls: string[];
  let pointers: string[];
  let ctx: RenameCtx;
  let rename: ReturnType<typeof makeRename>;
  let rowSeq = 0;

  const mountRow = async (key: string, opts?: { renameWidth?: number; dangling?: boolean }): Promise<void> => {
    const id = `tfm-tile-${rowSeq++}`;
    const labelId = `${id}-label`;
    if (opts?.dangling) symlinkSync(path.join(dir, `missing-target-for-${path.basename(key)}`), key);
    else writeFileSync(key, "");
    const row = Box({
      id,
      width: 70,
      height: 2,
      flexDirection: "row",
      alignItems: "center",
      columnGap: 1,
      paddingLeft: 1,
    });
    row.add(Box({ id: `${id}-icon`, width: 3, height: 1 }));
    row.add(Text({ id: labelId, content: path.basename(key) }));
    row.add(Box({ flexGrow: 1 }));
    row.add(Text({ content: "     0 B" }));
    row.add(Text({ content: "2026-09-04 09:00" }));
    t.renderer.root.add(row);
    ctx.tileRefs.set(key, {
      tileId: id,
      labelId,
      baseFg: "#fff",
      ...(opts?.renameWidth !== undefined ? { renameWidth: opts.renameWidth } : {}),
    });
    await t.renderOnce();
  };

  beforeAll(async () => {
    t = await createTestRenderer({ width: 80, height: 12 });
    dir = mkdtempSync(path.join(os.tmpdir(), "tfm-rename-widget-"));
    calls = [];
    pointers = [];

    ctx = {
      prefix: () => "tfm-",
      renderer: () => t.renderer,
      byId: (id) => t.renderer.root.findDescendantById(id),
      colors: () => defaultTheme,
      tileW: () => 20,
      tileRefs: new Map(),
      stripSelectable: () => {},
      renderAll: () => calls.push("renderAll"),
      renderGrid: () => {
        calls.push("renderGrid");
        return Promise.resolve();
      },
      performRename: (p, name) => {
        calls.push(`rename:${path.basename(p)}->${name}`);
        return Promise.resolve();
      },
      pushUndoBatch: (label, undos, redos) => calls.push(`undo:${label}:${undos.length}:${redos.length}`),
      notify: (msg, title, level) => calls.push(`notify:${title}:${level}:${msg}`),
      isVirtualCwd: () => false,
      inTrashView: () => false,
      cwd: () => dir,
      focusKeys: () => [path.join(dir, "Untitled.txt")],
      selectTileAt: () => true,
      setPointer: (s) => void pointers.push(s),
    };
    rename = makeRename(ctx);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    t.renderer.destroy();
  });

  test("committing a create keeps ONE undo batch and reports Created, not Renamed", async () => {
    calls.length = 0;
    await mountRow(path.join(dir, "Untitled.txt"));
    rename.startInlineCreate("file"); // makes "Untitled 2.txt" (Untitled.txt taken)
    ctx.tileRefs.set(path.join(dir, "Untitled 2.txt"), ctx.tileRefs.get(path.join(dir, "Untitled.txt"))!);
    // the create → renderGrid → rename chain is fire-and-forget: poll for
    // the edit input instead of assuming a tick
    const deadline = Date.now() + 2000;
    while (!t.renderer.root.findDescendantById("tfm-rename-input") && Date.now() < deadline) await Bun.sleep(5);
    await t.renderOnce();
    const input = t.renderer.root.findDescendantById("tfm-rename-input") as any;
    input.value = "notes.txt";
    rename.finishInlineRename(true);
    await Bun.sleep(30);
    await t.renderOnce();
    const undoCalls = calls.filter((c) => c.startsWith("undo:"));
    expect(undoCalls).toEqual(["undo:new file notes.txt:1:1"]); // single batch, final name
    expect(calls).toContain("notify:create:success:Created notes.txt · ctrl+z to undo");
    expect(calls.some((c) => c.startsWith("rename:"))).toBe(false); // no rename detour
    expect(calls).toContain("renderAll");
    // the file landed under the typed name; no placeholder left behind
    expect(existsSync(path.join(dir, "notes.txt"))).toBe(true);
    expect(existsSync(path.join(dir, "Untitled 2.txt"))).toBe(false);
  });

  test("committing a create onto an occupied name dedupes instead of overwriting", async () => {
    // the typed name is taken at commit time: the atomic link(2) claim fails
    // EEXIST and the landing retries past it — the occupant must survive
    // byte-identical, the creation lands deduped
    calls.length = 0;
    writeFileSync(path.join(dir, "taken.txt"), "precious");
    await mountRow(path.join(dir, "Untitled.txt"));
    rename.startInlineCreate("file");
    const deadline = Date.now() + 2000;
    while (!t.renderer.root.findDescendantById("tfm-rename-input") && Date.now() < deadline) await Bun.sleep(5);
    await t.renderOnce();
    const input = t.renderer.root.findDescendantById("tfm-rename-input") as any;
    input.value = "taken.txt";
    rename.finishInlineRename(true);
    const landed = Date.now() + 2000;
    while (!calls.some((c) => c.startsWith("undo:new file")) && Date.now() < landed) await Bun.sleep(5);
    expect(readFileSync(path.join(dir, "taken.txt"), "utf8")).toBe("precious");
    expect(existsSync(path.join(dir, "taken (copy).txt"))).toBe(true);
    expect(calls).toContain("notify:create:success:Created taken (copy).txt · ctrl+z to undo");
  });

  test("cancelling a rename restores the label at its ORIGINAL row index (not the end)", async () => {
    calls.length = 0;
    const key = path.join(dir, "second.txt");
    await mountRow(key);
    rename.startInlineRename(key);
    await t.renderOnce();
    rename.finishInlineRename(false); // esc/empty: no commit
    await t.renderOnce();
    const row = ctx.byId(ctx.tileRefs.get(key)!.tileId) as any;
    const ids = row.getChildren().map((c: any) => c.id ?? "?");
    expect(ids.indexOf(ctx.tileRefs.get(key)!.labelId)).toBe(1); // after the icon, before spacer/size/date
    expect(ids[ids.length - 1]).not.toBe(ctx.tileRefs.get(key)!.labelId);
  });
  test("list rename editor uses the row name-column width, not the grid tile width", async () => {
    const key = path.join(dir, "wide-list-name.txt");
    await mountRow(key, { renameWidth: 40 });
    rename.startInlineRename(key);
    await t.renderOnce();
    const input = t.renderer.root.findDescendantById("tfm-rename-input") as any;
    expect(input.width).toBe(40);
    rename.finishInlineRename(false);
  });

  test("dangling symlink opens rename editor (no source-gone)", async () => {
    calls.length = 0;
    const key = path.join(dir, "lonely-link.txt");
    await mountRow(key, { dangling: true });
    rename.startInlineRename(key);
    await t.renderOnce();
    expect(t.renderer.root.findDescendantById("tfm-rename-input")).toBeTruthy();
    expect(calls.some((c) => c.includes("source gone"))).toBe(false);
    rename.finishInlineRename(false);
  });

  test("start sets the text pointer, finish restores default", async () => {
    pointers.length = 0;
    const key = path.join(dir, "ptr.txt");
    await mountRow(key);
    rename.startInlineRename(key);
    expect(pointers).toEqual(["text"]);
    rename.finishInlineRename(false);
    expect(pointers).toEqual(["text", "default"]);
  });
});

describe("makeRename inline-create claim race", () => {
  let t: TestRendererSetup;
  let cwdDir: string;
  let calls: string[];
  let undoBatches: Array<{ label: string; undos: any[]; redos: any[] }>;
  let ctx: RenameCtx;
  let rename: ReturnType<typeof makeRename>;
  let rowSeq = 0;
  const realOccupied = fsutil.pathOccupied;

  const mountRow = async (key: string): Promise<void> => {
    if (ctx.tileRefs.has(key)) return;
    const id = `tfm-race-tile-${rowSeq++}`;
    const labelId = `${id}-label`;
    const row = Box({
      id,
      width: 70,
      height: 2,
      flexDirection: "row",
      alignItems: "center",
      columnGap: 1,
      paddingLeft: 1,
    });
    row.add(Box({ id: `${id}-icon`, width: 3, height: 1 }));
    row.add(Text({ id: labelId, content: path.basename(key) }));
    row.add(Box({ flexGrow: 1 }));
    t.renderer.root.add(row);
    ctx.tileRefs.set(key, { tileId: id, labelId, baseFg: "#fff" });
    await t.renderOnce();
  };

  const waitFor = async (cond: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 3000;
    while (!cond() && Date.now() < deadline) await Bun.sleep(5);
    if (!cond()) throw new Error(`timeout waiting for ${what}`);
  };

  beforeAll(async () => {
    t = await createTestRenderer({ width: 80, height: 12 });
    cwdDir = mkdtempSync(path.join(os.tmpdir(), "tfm-rename-race-"));
    calls = [];
    undoBatches = [];
    ctx = {
      prefix: () => "tfm-",
      renderer: () => t.renderer,
      byId: (id) => t.renderer.root.findDescendantById(id),
      colors: () => defaultTheme,
      tileW: () => 20,
      tileRefs: new Map(),
      stripSelectable: () => {},
      renderAll: () => calls.push("renderAll"),
      renderGrid: () => {
        calls.push("renderGrid");
        return (async () => {
          for (const name of readdirSync(cwdDir).sort()) await mountRow(path.join(cwdDir, name));
        })();
      },
      performRename: (p, name) => {
        calls.push(`rename:${path.basename(p)}->${name}`);
        return Promise.resolve();
      },
      pushUndoBatch: (label, undos, redos) => {
        calls.push(`undo:${label}`);
        undoBatches.push({ label, undos, redos });
      },
      notify: (msg, title, level) => calls.push(`notify:${title}:${level}:${msg}`),
      isVirtualCwd: () => false,
      inTrashView: () => false,
      cwd: () => cwdDir,
      focusKeys: () =>
        readdirSync(cwdDir)
          .sort()
          .map((n) => path.join(cwdDir, n)),
      selectTileAt: () => true,
      setPointer: () => {},
    };
    rename = makeRename(ctx);
  });

  afterAll(() => {
    rmSync(cwdDir, { recursive: true, force: true });
    t.renderer.destroy();
  });

  // stale occupancy check: the first probe of `raced` lies (name looks free),
  // later probes are honest — the deterministic stand-in for a racer who
  // claims the name between the check and the write
  const lieOnce = (raced: string) => {
    let lied = false;
    return spyOn(fsutil, "pathOccupied").mockImplementation((p: string) => {
      if (!lied && p === raced) {
        lied = true;
        return false;
      }
      return realOccupied(p);
    });
  };

  test("file create raced on Untitled.txt keeps the occupant and lands at Untitled 2.txt", async () => {
    calls.length = 0;
    const raced = path.join(cwdDir, "Untitled.txt");
    writeFileSync(raced, "keep-me");
    const spy = lieOnce(raced);
    try {
      rename.startInlineCreate("file");
      await waitFor(() => rename.isRenaming(), "rename editor opens");
      const editing = rename.renameEditKey()!;
      expect(readFileSync(raced, "utf8")).toBe("keep-me");
      expect(path.basename(editing)).toBe("Untitled 2.txt");
      expect(existsSync(path.join(cwdDir, "Untitled 2.txt"))).toBe(true);
    } finally {
      spy.mockRestore();
      rename.finishInlineRename(false);
    }
  });

  test("folder create raced + cancelled leaves the raced occupant's contents intact", async () => {
    calls.length = 0;
    const raced = path.join(cwdDir, "Untitled folder");
    mkdirSync(raced, { recursive: true });
    writeFileSync(path.join(raced, "sentinel.txt"), "keep-me");
    const spy = lieOnce(raced);
    try {
      rename.startInlineCreate("folder");
      await waitFor(() => rename.isRenaming(), "rename editor opens");
      const editing = rename.renameEditKey()!;
      rename.finishInlineRename(false);
      await waitFor(() => !existsSync(editing), "placeholder removed");
      expect(readFileSync(path.join(raced, "sentinel.txt"), "utf8")).toBe("keep-me");
      expect(path.basename(editing)).toBe("Untitled folder 2");
    } finally {
      spy.mockRestore();
      rename.finishInlineRename(false);
    }
  });
  test("folder create commit tolerates placeholder gaining contents (rmdir ENOTEMPTY)", async () => {
    calls.length = 0;
    const batchIdx = undoBatches.length;
    rename.startInlineCreate("folder");
    await waitFor(() => rename.isRenaming(), "rename editor opens");
    const editing = rename.renameEditKey()!;
    // placeholder gains a file before commit: rmdir(k) will ENOTEMPTY
    writeFileSync(path.join(editing, "kept.txt"), "keep-me");
    await t.renderOnce();
    const input = t.renderer.root.findDescendantById("tfm-rename-input") as any;
    expect(input).toBeTruthy();
    input.value = "landed-folder";
    rename.finishInlineRename(true);
    await waitFor(() => undoBatches.length > batchIdx, "undo batch pushed");
    await waitFor(
      () => calls.some((c) => c === "notify:create:success:Created landed-folder \u00b7 ctrl+z to undo"),
      "success notify",
    );
    expect(calls.some((c) => c.startsWith("notify:create failed"))).toBe(false);
    expect(existsSync(path.join(cwdDir, "landed-folder"))).toBe(true);
    // placeholder and its contents survive: rmdir failure tolerated, not forced
    expect(readFileSync(path.join(editing, "kept.txt"), "utf8")).toBe("keep-me");
    // undo removes the landed folder
    await undoBatches[batchIdx]!.undos[0]();
    expect(existsSync(path.join(cwdDir, "landed-folder"))).toBe(false);
  });
});

const defaultTheme = {
  hoverBg: "#000",
  accentBg: "#111",
  white: "#fff",
} as any;
