import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Box } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { makeColumnsModel, makeColumnsRenderer, type ColumnsRendererCtx } from "../ui/ui-columns";
import type { Entry } from "../fs/listing";
import type { KeyAction } from "../config/config-schema";

// Fake listing backend: a simple in-memory tree rooted at /root.
const makeFs = () => {
  const tree: Record<string, Entry[]> = {
    "/root": [
      { name: "sub", isDir: true, abs: "/root/sub" },
      { name: "a.txt", isDir: false, abs: "/root/a.txt", size: 12, mtimeMs: 1 },
      { name: "b.txt", isDir: false, abs: "/root/b.txt", size: 4, mtimeMs: 2 },
    ],
    "/root/sub": [
      { name: "deep", isDir: true, abs: "/root/sub/deep" },
      { name: "c.txt", isDir: false, abs: "/root/sub/c.txt", size: 7, mtimeMs: 3 },
    ],
    "/root/sub/deep": [{ name: "d.txt", isDir: false, abs: "/root/sub/deep/d.txt", size: 1, mtimeMs: 4 }],
  };
  const listDir = async (dir: string): Promise<Entry[]> => tree[dir] ?? [];
  return { listDir, tree };
};

describe("columns selection sink (status/preview/actions)", () => {
  test("emits the active entry on init/select/moveRow/moveCol/backspace", async () => {
    const fs = makeFs();
    const seen: Array<[string, boolean]> = [];
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: fs.listDir,
      readFile: async (p) => `content of ${path.basename(p)}`,
      onSelect: (p, isDir) => seen.push([p, isDir]),
    });
    await m.init();
    expect(seen.at(-1)).toEqual(["/root/sub", true]);
    await m.select(0, 1); // a.txt (file)
    expect(seen.at(-1)).toEqual(["/root/a.txt", false]);
    await m.select(0, 2); // b.txt (file)
    expect(seen.at(-1)).toEqual(["/root/b.txt", false]);
    await m.select(0, 0); // sub dir -> second column (deep)
    expect(seen.at(-1)).toEqual(["/root/sub/deep", true]);
    await m.moveRow(1); // c.txt
    expect(seen.at(-1)).toEqual(["/root/sub/c.txt", false]);
    await m.backspace(); // pop back to the root column (its cursor is "sub")
    expect(seen.at(-1)).toEqual(["/root/sub", true]);
  });

  test("reload re-lists the open columns in place and drops a stale preview", async () => {
    const fs = makeFs();
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: fs.listDir,
      readFile: async (p) => `content of ${path.basename(p)}`,
    });
    await m.init();
    await m.select(0, 2); // b.txt with a preview
    expect(m.getPreview().path).toBe("/root/b.txt");
    // external delete + rename: b.txt gone, z.txt appeared
    fs.tree["/root"] = [
      { name: "sub", isDir: true, abs: "/root/sub" },
      { name: "a.txt", isDir: false, abs: "/root/a.txt", size: 12, mtimeMs: 1 },
      { name: "z.txt", isDir: false, abs: "/root/z.txt", size: 3, mtimeMs: 9 },
    ];
    await m.reload();
    const names = m.getColumns()[0]!.entries.map((e) => e.name);
    expect(names).toEqual(["sub", "a.txt", "z.txt"]);
    expect(names).not.toContain("b.txt");
    // the vanished file's preview must not linger
    expect(m.getPreview().path).toBeNull();
  });

  test("reload keeps the column stack and the row cursor", async () => {
    const fs = makeFs();
    const m = makeColumnsModel({ cwd: "/root", showHidden: false, sortBy: "name", sortAsc: true, listDir: fs.listDir });
    await m.init();
    await m.select(0, 0); // root + sub
    await m.moveRow(1); // c.txt in the sub column
    expect(m.getActiveCol()).toBe(1);
    await m.reload();
    expect(m.getColumns().map((c) => c.dir)).toEqual(["/root", "/root/sub"]);
    expect(m.getActiveCol()).toBe(1);
    expect(m.getColumns()[1]!.sel).toBe(1);
  });

  test("reload recovers an initially empty folder once it fills", async () => {
    const tree: Record<string, Entry[]> = { "/root": [] };
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: async (dir) => tree[dir] ?? [],
    });
    await m.init();
    expect(m.getColumns()).toHaveLength(1);
    tree["/root"] = [{ name: "later.txt", isDir: false, abs: "/root/later.txt", size: 1, mtimeMs: 1 }];
    await m.reload();
    expect(m.getColumns()[0]!.entries.map((e) => e.name)).toEqual(["later.txt"]);
  });
});

const COLORS: any = {
  bg: "#111111",
  hoverBg: "#222222",
  accent: "#7aa2f7",
  accentBg: "#333333",
  sidebarFg: "#aaaaaa",
  sidebarFgMuted: "#666666",
  divider: "#333333",
};
const defaults: Record<string, string[]> = {
  moveLeft: ["left"],
  moveRight: ["right"],
  moveUp: ["up"],
  moveDown: ["down"],
  openSelected: ["return", "enter"],
  parentDir: ["backspace"],
};
// `over` swaps the live bits a test must drive (state, scroller) on top of the
// fixture defaults.
const makeRenderer = (binds: Record<string, string[]> | null, over: Partial<ColumnsRendererCtx> = {}) => {
  const ctx: ColumnsRendererCtx = {
    termW: () => 80,
    termH: () => 24,
    scroller: () => null,
    openFileDefault: () => {},
    navigate: () => {},
    state: { cwd: "/root", showHidden: false, sortBy: "name", sortAsc: true },
    searchQuery: () => "",
    recursiveSearch: () => false,
    pathEditMode: () => false,
    sw: () => 0,
    tileW: () => 10,
    tileH: () => 3,
    iconCells: () => 2,
    listRowH: () => 1,
    uiStyle: () => "solid",
    colors: () => COLORS,
    previewEnabled: () => false,
    previewWidth: () => 0,
    viewMode: () => "columns",
    transparentForce: () => false,
    wrapMode: () => "none",
    reservedRight: () => 0,
    cellMetrics: () => ({ cellW: 10, cellH: 20, aspect: 0.5 }),
    makeIconSlot: () => ({ el: null, slotId: "s", spec: {} }) as any,
    pushThumbJob: () => {},
    nextIconId: () => "x",
    drainIconQueue: () => {},
    drainThumbs: () => {},
    stripSelectable: () => {},
    waitForResolution: async () => {},
    clearRenameEdit: () => {},
    selection: {} as any,
    entryMouseHandlers: () => ({}) as any,
    isCutKey: () => false,
    fileAnim: () => null,
    fileAnimVisibleOnly: () => false,
    keybinds: (a: KeyAction) => binds?.[a] ?? [],
    onSelect: () => {},
    ...over,
  };
  return makeColumnsRenderer(ctx);
};

describe("columns key claims (modifiers/remaps fall through)", () => {
  test("plain arrows/enter/backspace are claimed", () => {
    const r = makeRenderer(defaults);
    expect(r.handleKey({ name: "left" })).toBe(true);
    expect(r.handleKey({ name: "right" })).toBe(true);
    expect(r.handleKey({ name: "up" })).toBe(true);
    expect(r.handleKey({ name: "down" })).toBe(true);
    expect(r.handleKey({ name: "return" })).toBe(true);
    expect(r.handleKey({ name: "backspace" })).toBe(true);
  });

  test("modifier chords fall through (alt+left history, alt+up parent, shift+arrow extend)", () => {
    const r = makeRenderer(defaults);
    expect(r.handleKey({ name: "left", meta: true })).toBe(false);
    expect(r.handleKey({ name: "up", option: true })).toBe(false);
    expect(r.handleKey({ name: "down", shift: true })).toBe(false);
    expect(r.handleKey({ name: "right", super: true })).toBe(false);
  });

  test("a remap moves the claim to the new key and frees the old one", () => {
    const r = makeRenderer({ ...defaults, moveLeft: ["ctrl+b"] });
    expect(r.handleKey({ name: "left" })).toBe(false);
    expect(r.handleKey({ name: "b", ctrl: true })).toBe(true);
  });

  test("an action with no bound spec matches only its unmodified default key", () => {
    const r = makeRenderer(null);
    expect(r.handleKey({ name: "left" })).toBe(true);
    expect(r.handleKey({ name: "left", meta: true })).toBe(false);
  });
});

describe("columns model (path resolution)", () => {
  test("starts at the root with its entries", async () => {
    const fs = makeFs();
    const m = makeColumnsModel({ cwd: "/root", showHidden: false, sortBy: "name", sortAsc: true, listDir: fs.listDir });
    await m.init();
    const cols = m.getColumns();
    expect(cols.length).toBe(1);
    expect(cols[0]!.dir).toBe("/root");
    expect(cols[0]!.entries.map((e) => e.name)).toEqual(["sub", "a.txt", "b.txt"]);
    expect(m.getActiveCol()).toBe(0);
  });

  test("selecting a directory opens the next column with its children", async () => {
    const fs = makeFs();
    const m = makeColumnsModel({ cwd: "/root", showHidden: false, sortBy: "name", sortAsc: true, listDir: fs.listDir });
    await m.init();
    // click "sub" (index 0)
    await m.select(0, 0);
    const cols = m.getColumns();
    expect(cols.length).toBe(2);
    expect(cols[1]!.dir).toBe("/root/sub");
    expect(cols[1]!.entries.map((e) => e.name)).toEqual(["deep", "c.txt"]);
    expect(m.getActiveCol()).toBe(1);
  });

  test("selecting a directory deeper collapses columns past it", async () => {
    const fs = makeFs();
    const m = makeColumnsModel({ cwd: "/root", showHidden: false, sortBy: "name", sortAsc: true, listDir: fs.listDir });
    await m.init();
    await m.select(0, 0); // /root/sub
    await m.select(1, 0); // /root/sub/deep
    expect(m.getColumns().length).toBe(3);
    // now re-click the root's "sub" (col 0, idx 0) — must collapse cols 1..2 and reopen
    await m.select(0, 0);
    const cols = m.getColumns();
    expect(cols.length).toBe(2);
    expect(cols[1]!.dir).toBe("/root/sub");
    expect(m.getActiveCol()).toBe(1);
  });

  test("selecting a file collapses past it and shows a preview", async () => {
    const fs = makeFs();
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: fs.listDir,
      readFile: async (p) => `content of ${path.basename(p)}`,
    });
    await m.init();
    await m.select(0, 0); // /root/sub
    await m.select(1, 0); // /root/sub/deep
    expect(m.getColumns().length).toBe(3);
    // select a file in col 2 (d.txt)
    await m.select(2, 0);
    const cols = m.getColumns();
    expect(cols.length).toBe(3);
    expect(m.getPreview().path).toBe("/root/sub/deep/d.txt");
    expect(m.getPreview().text).toBe("content of d.txt");
  });

  test("backspace collapses one column", async () => {
    const fs = makeFs();
    const m = makeColumnsModel({ cwd: "/root", showHidden: false, sortBy: "name", sortAsc: true, listDir: fs.listDir });
    await m.init();
    await m.select(0, 0);
    expect(m.getColumns().length).toBe(2);
    const handled = await m.backspace();
    expect(handled).toBe(true);
    expect(m.getColumns().length).toBe(1);
    expect(m.getColumns()[0]!.dir).toBe("/root");
  });

  test("backspace on the root navigates to the parent directory", async () => {
    const fs = makeFs();
    let navigatedTo = "";
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: fs.listDir,
      onNavigate: (dir) => {
        navigatedTo = dir;
      },
    });
    await m.init();
    const handled = await m.backspace();
    expect(handled).toBe(true);
    expect(navigatedTo).toEqual("/");
    // backspace delegates to the caller's nav; the model keeps its column
    // until the rebuild lands the parent dir
    expect(m.getColumns()[0]!.dir).toBe("/root");
  });

  test("left/right move the active column", async () => {
    const fs = makeFs();
    const m = makeColumnsModel({ cwd: "/root", showHidden: false, sortBy: "name", sortAsc: true, listDir: fs.listDir });
    await m.init();
    await m.select(0, 0); // 2 columns, active=1
    m.moveCol(-1);
    expect(m.getActiveCol()).toBe(0);
    m.moveCol(1);
    expect(m.getActiveCol()).toBe(1);
    // clamped
    m.moveCol(9);
    expect(m.getActiveCol()).toBe(1);
    m.moveCol(-9);
    expect(m.getActiveCol()).toBe(0);
  });
});

describe("columns re-list with the live sort/hidden toggles", () => {
  test("setOptions reaches the lister on the next init and reload", async () => {
    const seen: Array<[boolean, string, boolean]> = [];
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: async (_dir, showHidden, sortBy, sortAsc) => {
        seen.push([showHidden, sortBy, sortAsc]);
        return [{ name: "x.txt", isDir: false }];
      },
    });
    await m.init();
    expect(seen.at(-1)).toEqual([false, "name", true]);
    m.setOptions({ showHidden: true, sortBy: "size", sortAsc: false });
    await m.init();
    expect(seen.at(-1)).toEqual([true, "size", false]);
    await m.reload();
    expect(seen.at(-1)).toEqual([true, "size", false]);
  });

  test("toggling showHidden/sort on the pane state re-lists the rendered column", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-columns-"));
    writeFileSync(path.join(dir, "a.txt"), "aaaaa");
    writeFileSync(path.join(dir, "b.txt"), "b");
    writeFileSync(path.join(dir, ".hidden.txt"), "hh");
    const t = await createTestRenderer({ width: 80, height: 24 });
    try {
      t.renderer.root.add(Box({ id: "tfm-columns-probe", flexDirection: "column", flexGrow: 1 }));
      await t.renderOnce();
      const scroller = { content: t.renderer.root.findDescendantById("tfm-columns-probe")!, scrollTop: 0 };
      const state: any = { cwd: dir, showHidden: false, sortBy: "name", sortAsc: true };
      const r = makeRenderer(defaults, { state, scroller: () => scroller });
      const names = (): Array<string | null> =>
        [0, 1, 2].map((i) => {
          const row: any = t.renderer.root.findDescendantById(`tfm-col-0-entry-${i}`);
          const text: any = row?.getChildren?.()[0];
          return text ? text.chunks.map((c: any) => c.text).join("") : null;
        });
      await r.renderColumns();
      expect(names()).toEqual(["a.txt", "b.txt", null]);
      state.showHidden = true;
      await r.renderColumns();
      expect(names()).toEqual([".hidden.txt", "a.txt", "b.txt"]);
      state.sortBy = "size";
      state.sortAsc = false;
      await r.renderColumns();
      expect(names()).toEqual(["a.txt", ".hidden.txt", "b.txt"]);
    } finally {
      t.renderer.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("columns stale async completions", () => {
  test("a slow preview for an earlier file never lands under a later file", async () => {
    const fs = makeFs();
    const seen: Array<[string, boolean]> = [];
    const readResolvers = new Map<string, (text: string) => void>();
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: fs.listDir,
      readFile: (p) =>
        new Promise<string | null>((resolve) => {
          readResolvers.set(p, resolve);
        }),
      onSelect: (p, isDir) => seen.push([p, isDir]),
    });
    await m.init();
    const first = m.select(0, 1); // a.txt, slow read
    const second = m.select(0, 2); // b.txt, last intent
    readResolvers.get("/root/b.txt")!("content of b.txt");
    await second;
    expect(m.getPreview()).toEqual({ path: "/root/b.txt", text: "content of b.txt" });
    expect(seen.at(-1)).toEqual(["/root/b.txt", false]);
    readResolvers.get("/root/a.txt")!("content of a.txt");
    await first;
    // the stale completion must not swap the preview pair or re-emit
    expect(m.getPreview()).toEqual({ path: "/root/b.txt", text: "content of b.txt" });
    expect(m.getColumns()[0]!.sel).toBe(2);
    expect(seen.at(-1)).toEqual(["/root/b.txt", false]);
    expect(seen.some(([p]) => p === "/root/a.txt")).toBe(false);
  });

  test("a slow directory listing for an earlier selection never overwrites a later one", async () => {
    const tree: Record<string, Entry[]> = {
      "/root": [
        { name: "dirA", isDir: true, abs: "/root/dirA" },
        { name: "dirB", isDir: true, abs: "/root/dirB" },
      ],
      "/root/dirA": [{ name: "a.txt", isDir: false, abs: "/root/dirA/a.txt" }],
      "/root/dirB": [{ name: "b.txt", isDir: false, abs: "/root/dirB/b.txt" }],
    };
    let releaseDirA: (entries: Entry[]) => void = () => {};
    const dirAGate = new Promise<Entry[]>((resolve) => {
      releaseDirA = resolve;
    });
    const seen: Array<[string, boolean]> = [];
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: async (dir) => (dir === "/root/dirA" ? dirAGate : (tree[dir] ?? [])),
      readFile: async (p) => `content of ${path.basename(p)}`,
      onSelect: (p, isDir) => seen.push([p, isDir]),
    });
    await m.init();
    const first = m.select(0, 0); // dirA, slow listing
    const second = m.select(0, 1); // dirB, last intent
    await second;
    expect(m.getColumns().map((c) => c.dir)).toEqual(["/root", "/root/dirB"]);
    expect(m.getActiveCol()).toBe(1);
    expect(seen.at(-1)).toEqual(["/root/dirB/b.txt", false]);
    releaseDirA(tree["/root/dirA"]!);
    await first;
    expect(m.getColumns().map((c) => c.dir)).toEqual(["/root", "/root/dirB"]);
    expect(m.getColumns()[1]!.entries.map((e) => e.name)).toEqual(["b.txt"]);
    expect(m.getActiveCol()).toBe(1);
    expect(seen.at(-1)).toEqual(["/root/dirB/b.txt", false]);
  });

  test("a watcher reload finishing after user navigation does not overwrite it", async () => {
    const fs = makeFs();
    const seen: Array<[string, boolean]> = [];
    let deferred = false;
    const pending: Array<{ dir: string; resolve: (entries: Entry[]) => void }> = [];
    const listDir = (dir: string): Promise<Entry[]> => {
      if (!deferred) return Promise.resolve(fs.tree[dir] ?? []);
      return new Promise<Entry[]>((resolve) => {
        pending.push({ dir, resolve });
      });
    };
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir,
      readFile: async (p) => `content of ${path.basename(p)}`,
      onSelect: (p, isDir) => seen.push([p, isDir]),
    });
    await m.init();
    await m.select(0, 0); // root + sub, active column 1
    deferred = true;
    const reloading = m.reload(); // stalls on the gated /root listing
    deferred = false;
    await m.select(0, 1); // user navigates to a.txt during the reload
    expect(m.getColumns().map((c) => c.dir)).toEqual(["/root"]);
    expect(m.getPreview()).toEqual({ path: "/root/a.txt", text: "content of a.txt" });
    for (const p of pending.splice(0)) p.resolve(fs.tree[p.dir] ?? []);
    await reloading;
    expect(m.getColumns().map((c) => c.dir)).toEqual(["/root"]);
    expect(m.getColumns()[0]!.sel).toBe(1);
    expect(m.getActiveCol()).toBe(0);
    expect(m.getPreview()).toEqual({ path: "/root/a.txt", text: "content of a.txt" });
    expect(seen.at(-1)).toEqual(["/root/a.txt", false]);
  });

  test("a reload during a slow preview of the same file refills the preview", async () => {
    const fs = makeFs();
    const reads: Array<{ path: string; resolve: (text: string) => void }> = [];
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: fs.listDir,
      readFile: (p) =>
        new Promise<string | null>((resolve) => {
          reads.push({ path: p, resolve });
        }),
    });
    await m.init();
    const selecting = m.select(0, 1); // a.txt, read in flight
    const reloading = m.reload(); // supersedes that read, same active file
    for (let i = 0; i < 200 && reads.length < 2; i++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(reads.map((r) => r.path)).toEqual(["/root/a.txt", "/root/a.txt"]);
    reads[1]!.resolve("content of a.txt");
    await reloading;
    expect(m.getPreview()).toEqual({ path: "/root/a.txt", text: "content of a.txt" });
    // the superseded original read lands last and must not corrupt the pair
    reads[0]!.resolve("content of a.txt");
    await selecting;
    expect(m.getPreview()).toEqual({ path: "/root/a.txt", text: "content of a.txt" });
  });
});

describe("columns preview of special files", () => {
  test("a character device (/dev/null) shows the not-a-regular-file placeholder, never a read", async () => {
    const m = makeColumnsModel({
      cwd: "/root",
      showHidden: false,
      sortBy: "name",
      sortAsc: true,
      listDir: async () => [{ name: "null", isDir: false, abs: "/dev/null" }],
    });
    await m.init();
    await m.select(0, 0);
    expect(m.getPreview()).toEqual({ path: "/dev/null", text: "[Not a regular file]" });
  });

  test("a symlink to a character device shows the placeholder too (stat follows links)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-columns-link-"));
    try {
      const link = path.join(dir, "null-link");
      symlinkSync("/dev/null", link);
      const m = makeColumnsModel({
        cwd: dir,
        showHidden: false,
        sortBy: "name",
        sortAsc: true,
        listDir: async () => [{ name: "null-link", isDir: false, abs: link }],
      });
      await m.init();
      await m.select(0, 0);
      expect(m.getPreview()).toEqual({ path: link, text: "[Not a regular file]" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("columns preview follows external edits (watcher reload)", () => {
  test("reload re-reads an edited previewed file and leaves an unchanged one cached", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-columns-preview-"));
    try {
      const file = path.join(dir, "a.txt");
      writeFileSync(file, "old content");
      let reads = 0;
      const m = makeColumnsModel({
        cwd: dir,
        showHidden: false,
        sortBy: "name",
        sortAsc: true,
        listDir: async () => [{ name: "a.txt", isDir: false, abs: file }],
        readFile: async (p) => {
          reads++;
          return readFileSync(p, "utf8");
        },
      });
      await m.init();
      await m.select(0, 0);
      expect(m.getPreview()).toEqual({ path: file, text: "old content" });
      expect(reads).toBe(1);
      // unchanged file: a watcher-tick reload must not re-read from disk
      await m.reload();
      expect(m.getPreview().text).toBe("old content");
      expect(reads).toBe(1);
      // external edit (different size, so the follow-stat signature differs
      // even inside one mtime tick): reload shows the new body
      writeFileSync(file, "new content, longer");
      await m.reload();
      expect(m.getPreview()).toEqual({ path: file, text: "new content, longer" });
      expect(reads).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the prod stat/read path also refreshes an edited preview on reload", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-columns-preview-prod-"));
    try {
      const file = path.join(dir, "a.txt");
      writeFileSync(file, "v1");
      const m = makeColumnsModel({
        cwd: dir,
        showHidden: false,
        sortBy: "name",
        sortAsc: true,
        listDir: async () => [{ name: "a.txt", isDir: false, abs: file }],
      });
      await m.init();
      await m.select(0, 0);
      expect(m.getPreview()).toEqual({ path: file, text: "v1" });
      writeFileSync(file, "v2 changed");
      await m.reload();
      expect(m.getPreview()).toEqual({ path: file, text: "v2 changed" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
