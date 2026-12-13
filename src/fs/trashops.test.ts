import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathOccupied, trashDir, trashFilesDir, xdgTrashMove, xdgTrashMoveToRoot } from "./fsutil";
import { makeTrashConfirms, makeTrashOps, trashOrigPath, trashOrigPathForFile, type TrashOpsSink } from "./trashops";
import type { UndoUnit } from "../app/undo";

const oldDataHome = process.env.XDG_DATA_HOME;
const oldHome = process.env.HOME;
afterEach(() => {
  if (oldDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = oldDataHome;
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
});

const sandbox = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tfm-trash-"));
  process.env.XDG_DATA_HOME = path.join(root, "data");
  process.env.HOME = root; // restoreFromTrash may mkdir under orig path
  return root;
};

// the ops run fire-and-forget async — a fixed sleep races real fs work under
// suite load, so poll for a condition (or just settle when no fs change is
// expected) with a generous deadline
const settleUntil = async (cond: () => boolean): Promise<void> => {
  const deadline = Date.now() + 2000;
  while (!cond() && Date.now() < deadline) await Bun.sleep(10);
  await Bun.sleep(10);
};

const recordingSink = (): TrashOpsSink & {
  notes: string[];
  batches: { label: string; units: number; redos: number }[];
} => {
  const notes: string[] = [];
  const batches: { label: string; units: number; redos: number }[] = [];
  return {
    notes,
    batches,
    pushUndoBatch: (label, units, redos) => batches.push({ label, units: units.length, redos: redos.length }),
    notify: (msg, title, level) => notes.push(`notify:${title ?? ""}:${level ?? ""}:${msg}`),
    renderAll: () => notes.push("renderAll"),
  };
};

// capturing variant: keeps the undo/redo closures so redo-failure tests can
// invoke them directly (recordingSink above only counts them)
const capturingSink = (): {
  sink: ReturnType<typeof recordingSink>;
  pushed: { label: string; units: UndoUnit[]; redos: UndoUnit[] }[];
} => {
  const sink = recordingSink();
  const pushed: { label: string; units: UndoUnit[]; redos: UndoUnit[] }[] = [];
  sink.pushUndoBatch = (label, units, redos) => {
    pushed.push({ label, units, redos });
  };
  return { sink, pushed };
};

describe("trashPaths", () => {
  test("moves into XDG trash, writes trashinfo, pushes paired undo batch", async () => {
    const root = sandbox();
    try {
      const file = path.join(root, "doomed.txt");
      writeFileSync(file, "bye");
      const sink = recordingSink();
      const ops = makeTrashOps(sink, "linux");
      ops.trashPaths([file]);

      const hit = path.join(trashDir(process.platform), "files", "doomed.txt");
      await settleUntil(() => existsSync(hit));
      expect(existsSync(hit)).toBe(true);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(path.join(trashDir(process.platform), "info", "doomed.txt.trashinfo"))).toBe(true);
      // the undo batch is pushed by the same fire-and-forget op AFTER the
      // move lands — settling only on the file races it under suite load
      await settleUntil(() => sink.batches.length === 1);
      expect(sink.batches.length).toBe(1);
      expect(sink.batches[0]!.label).toBe("trash 1 item");
      expect(sink.batches[0]!.units).toBe(1);
      expect(sink.batches[0]!.redos).toBe(1);
      expect(sink.notes.some((n) => n === "notify:trash:success:Trashed 1 item · ctrl+z to undo")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("failure is counted with reason, not thrown", async () => {
    const root = sandbox();
    try {
      const sink = recordingSink();
      const ops = makeTrashOps(sink, "linux");
      ops.trashPaths([path.join(root, "missing.bin")]);
      await settleUntil(() => sink.notes.some((n) => n.startsWith("notify:trash failed")));
      expect(sink.notes.some((n) => n.includes("Trashed 0 of 1") && n.includes("FAILED"))).toBe(true);
      expect(sink.notes.some((n) => n.startsWith("notify:trash failed"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("onEvent fires with the stable op name (trash, not trashPaths)", async () => {
    const root = sandbox();
    try {
      const events: Array<{ op: string; paths: string[] }> = [];
      const file = path.join(root, "doomed.txt");
      writeFileSync(file, "bye");
      const sink = recordingSink();
      const ops = makeTrashOps({ ...sink, onEvent: (op, paths) => events.push({ op, paths }) }, "linux");
      await ops.trashPaths([file]);
      expect(events).toEqual([{ op: "trash", paths: [file] }]);
      // a throwing listener never breaks the op
      const ops2 = makeTrashOps(
        {
          ...sink,
          onEvent: () => {
            throw new Error("listener-boom");
          },
        },
        "linux",
      );
      const file2 = path.join(root, "doomed2.txt");
      writeFileSync(file2, "bye");
      await expect(ops2.trashPaths([file2])).resolves.toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("trashOrigPath", () => {
  test("parses Path= with url-decoding, file:// prefix tolerated", async () => {
    const root = sandbox();
    try {
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      writeFileSync(
        path.join(trashDir(process.platform), "info", "a.txt.trashinfo"),
        "[Trash Info]\nPath=/tmp/a%20b.txt\n",
      );
      writeFileSync(
        path.join(trashDir(process.platform), "info", "b.txt.trashinfo"),
        "[Trash Info]\nPath=file:///tmp/b.txt\n",
      );
      writeFileSync(
        path.join(trashDir(process.platform), "info", "c.txt.trashinfo"),
        "[Trash Info]\nPath=file://localhost/tmp/c%20d.txt\n",
      );
      writeFileSync(
        path.join(trashDir(process.platform), "info", "d.txt.trashinfo"),
        "[Trash Info]\nPath=file://somehost/tmp/d.txt\n",
      );
      expect(await trashOrigPath("a.txt")).toBe("/tmp/a b.txt");
      expect(await trashOrigPath("b.txt")).toBe("/tmp/b.txt");
      // authority hosts are stripped by the one decoder, never resolved
      // cwd-relative (file://host/path must not become <cwd>/host/path)
      expect(await trashOrigPath("c.txt")).toBe("/tmp/c d.txt");
      expect(await trashOrigPath("d.txt")).toBe("/tmp/d.txt");
      expect(await trashOrigPath("nope.txt")).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("restore resolves per-mount sibling trashinfo, not just home trash", async () => {
    const root = sandbox();
    try {
      const topRoot = path.join(root, "mnt-trash");
      const origDir = path.join(root, "orig2");
      mkdirSync(path.join(topRoot, "files"), { recursive: true });
      mkdirSync(path.join(topRoot, "info"), { recursive: true });
      mkdirSync(origDir, { recursive: true });
      writeFileSync(path.join(topRoot, "files", "usb.txt"), "data");
      writeFileSync(path.join(topRoot, "info", "usb.txt.trashinfo"), `[Trash Info]\nPath=${origDir}/usb.txt\n`);
      const sink = recordingSink();
      makeTrashOps(sink, "linux").restoreFromTrash([path.join(topRoot, "files", "usb.txt")]);
      await settleUntil(() => existsSync(path.join(origDir, "usb.txt")));
      expect(existsSync(path.join(origDir, "usb.txt"))).toBe(true);
      expect(existsSync(path.join(topRoot, "info", "usb.txt.trashinfo"))).toBe(false);
      await settleUntil(() => sink.batches.length === 1);
      expect(sink.batches[0]!.label).toBe("restore 1 item");
      expect(sink.notes.some((n) => n === "notify:restore:success:Restored 1 item · ctrl+z to undo")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a per-mount file with no sibling info never resolves to a home entry of the same name", async () => {
    const root = sandbox();
    try {
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      writeFileSync(
        path.join(trashDir(process.platform), "info", "clash.txt.trashinfo"),
        "[Trash Info]\nPath=/home/user/clash.txt\n",
      );
      const mnt = path.join(root, "mnt-clash");
      mkdirSync(path.join(mnt, "files"), { recursive: true });
      mkdirSync(path.join(mnt, "info"), { recursive: true });
      writeFileSync(path.join(mnt, "files", "clash.txt"), "usb-data");
      expect(await trashOrigPathForFile(path.join(mnt, "files", "clash.txt"))).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("restoreFromTrash", () => {
  test("moves back to original location and removes trashinfo", async () => {
    const root = sandbox();
    try {
      const origDir = path.join(root, "orig");
      mkdirSync(origDir, { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "files"), { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      writeFileSync(path.join(trashDir(process.platform), "files", "gone.txt"), "data");
      writeFileSync(
        path.join(trashDir(process.platform), "info", "gone.txt.trashinfo"),
        `[Trash Info]\nPath=${origDir}/gone.txt\n`,
      );
      const sink = recordingSink();
      makeTrashOps(sink, "linux").restoreFromTrash([path.join(trashDir(process.platform), "files", "gone.txt")]);
      await settleUntil(() => existsSync(path.join(origDir, "gone.txt")));
      expect(existsSync(path.join(origDir, "gone.txt"))).toBe(true);
      expect(existsSync(path.join(trashDir(process.platform), "info", "gone.txt.trashinfo"))).toBe(false);
      expect(sink.notes.some((n) => n === "notify:restore:success:Restored 1 item · ctrl+z to undo")).toBe(true);
      // restore is reversible: undo batch re-trashes the restored item
      expect(sink.batches.length).toBe(1);
      expect(sink.batches[0]!.label).toBe("restore 1 item");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("recreated original is never clobbered: restore bumps to (copy)", async () => {
    const root = sandbox();
    try {
      const origDir = path.join(root, "orig");
      mkdirSync(origDir, { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "files"), { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      writeFileSync(path.join(trashDir(process.platform), "files", "gone.txt"), "restored-data");
      writeFileSync(
        path.join(trashDir(process.platform), "info", "gone.txt.trashinfo"),
        `[Trash Info]\nPath=${origDir}/gone.txt\n`,
      );
      writeFileSync(path.join(origDir, "gone.txt"), "current-data");
      const sink = recordingSink();
      makeTrashOps(sink, "linux").restoreFromTrash([path.join(trashDir(process.platform), "files", "gone.txt")]);
      await settleUntil(() => existsSync(path.join(origDir, "gone (copy).txt")));
      expect(readFileSync(path.join(origDir, "gone.txt"), "utf8")).toBe("current-data");
      expect(readFileSync(path.join(origDir, "gone (copy).txt"), "utf8")).toBe("restored-data");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("trash/restore redo failures", () => {
  test("trash redo throws on a real failure instead of swallowing it, silent no-op when the path is absent", async () => {
    const root = sandbox();
    try {
      const file = path.join(root, "redo.txt");
      writeFileSync(file, "bye");
      const { sink, pushed } = capturingSink();
      await makeTrashOps(sink, "linux").trashPaths([file]);
      expect(pushed[0]!.label).toBe("trash 1 item");
      const redo = pushed[0]!.redos[0]!;
      // already trashed: orig absent is the redo end-state, a silent no-op
      await redo();
      // recreate orig, then break the trash lane (info dir replaced by a
      // file, so the move's mkdir fails): the redo must throw, not log-only
      writeFileSync(file, "back");
      const infoDir = path.join(trashDir(process.platform), "info");
      rmSync(infoDir, { recursive: true, force: true });
      writeFileSync(infoDir, "not a dir");
      await expect(redo()).rejects.toThrow();
      expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("trash redo trashes a dangling symlink at orig instead of silently no-oping", async () => {
    const root = sandbox();
    try {
      const file = path.join(root, "link-redo.txt");
      writeFileSync(file, "bye");
      const { sink, pushed } = capturingSink();
      await makeTrashOps(sink, "linux").trashPaths([file]);
      expect(pushed[0]!.label).toBe("trash 1 item");
      const redo = pushed[0]!.redos[0]!;
      // the restored orig is a dangling symlink: existsSync reads it absent,
      // lstat (pathOccupied) sees the occupant — redo must trash the link
      symlinkSync(path.join(root, "no-such-target"), file);
      expect(existsSync(file)).toBe(false);
      expect(pathOccupied(file)).toBe(true);
      await redo();
      expect(pathOccupied(file)).toBe(false);
      const landed = path.join(trashDir("linux"), "files", "link-redo.txt.2");
      expect(lstatSync(landed).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("restore redo throws on a real failure, and is a no-op before undo runs", async () => {
    const root = sandbox();
    try {
      const origDir = path.join(root, "orig-redo");
      mkdirSync(origDir, { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "files"), { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      const landed = path.join(trashDir(process.platform), "files", "back.txt");
      writeFileSync(landed, "data");
      writeFileSync(
        path.join(trashDir(process.platform), "info", "back.txt.trashinfo"),
        `[Trash Info]\nPath=${origDir}/back.txt\n`,
      );
      const { sink, pushed } = capturingSink();
      await makeTrashOps(sink, "linux").restoreFromTrash([landed]);
      expect(pushed[0]!.label).toBe("restore 1 item");
      const undo = pushed[0]!.units[0]!;
      const redo = pushed[0]!.redos[0]!;
      // undo has not run (no trash landing captured): nothing to redo
      await redo();
      await undo();
      expect(existsSync(path.join(origDir, "back.txt"))).toBe(false);
      // break the restore target: orig dir replaced by a regular file, so
      // safeRestoreMove's parent mkdir fails for real — redo must throw
      rmSync(origDir, { recursive: true, force: true });
      writeFileSync(origDir, "not a dir");
      await expect(redo()).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("restore undo re-trashes a restored dangling symlink instead of skipping it", async () => {
    const root = sandbox();
    try {
      const origDir = path.join(root, "orig-link");
      mkdirSync(origDir, { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "files"), { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      const landed = path.join(trashDir(process.platform), "files", "dead.txt");
      symlinkSync(path.join(root, "no-such-target"), landed);
      writeFileSync(
        path.join(trashDir(process.platform), "info", "dead.txt.trashinfo"),
        `[Trash Info]\nPath=${origDir}/dead.txt\n`,
      );
      const { sink, pushed } = capturingSink();
      await makeTrashOps(sink, "linux").restoreFromTrash([landed]);
      expect(pushed[0]!.label).toBe("restore 1 item");
      const restored = path.join(origDir, "dead.txt");
      // restore moved the link itself: dangling at its restored home
      expect(existsSync(restored)).toBe(false);
      expect(lstatSync(restored).isSymbolicLink()).toBe(true);
      await pushed[0]!.units[0]!();
      expect(pathOccupied(restored)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("darwin native trash (origin sidecar)", () => {
  // a native root is shape-based (.Trash), so the sandbox needs no real
  // ~/.Trash: the trash lane and the restore read the same sidecar next to it
  const nativeRoot = (root: string): string => {
    const trashRoot = path.join(root, ".Trash");
    mkdirSync(trashRoot, { recursive: true });
    return trashRoot;
  };

  test("parity: trash -> trashOrigPathForFile -> restore round-trips the origin", async () => {
    const root = sandbox();
    try {
      const trashRoot = nativeRoot(root);
      const origDir = path.join(root, "orig-darwin");
      mkdirSync(origDir, { recursive: true });
      const src = path.join(origDir, "note.txt");
      writeFileSync(src, "restore-me");
      const landing = await xdgTrashMoveToRoot(src, trashRoot, undefined, "darwin");
      const sidecar = path.join(trashRoot, ".tfm-info", "note.txt.trashinfo");
      expect(landing).toBe(path.join(trashRoot, "note.txt"));
      expect(existsSync(src)).toBe(false);
      expect(existsSync(sidecar)).toBe(true);
      expect(await trashOrigPathForFile(landing, "darwin")).toBe(src);

      const sink = recordingSink();
      await makeTrashOps(sink, "darwin").restoreFromTrash([landing]);
      expect(readFileSync(src, "utf8")).toBe("restore-me");
      expect(existsSync(landing)).toBe(false);
      expect(existsSync(sidecar)).toBe(false);
      expect(sink.batches.length).toBe(1);
      expect(sink.batches[0]!.label).toBe("restore 1 item");
      expect(sink.notes.some((n) => n === "notify:restore:success:Restored 1 item · ctrl+z to undo")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an item with no recorded origin never reports a restore that did not happen", async () => {
    const root = sandbox();
    try {
      const trashRoot = nativeRoot(root);
      const landing = path.join(trashRoot, "finder.txt");
      writeFileSync(landing, "no origin here");
      const sink = recordingSink();
      await makeTrashOps(sink, "darwin").restoreFromTrash([landing]);
      expect(existsSync(landing)).toBe(true); // nothing moved
      expect(sink.batches.length).toBe(0); // no undo unit
      expect(sink.notes.some((n) => n.startsWith("notify:restore failed:error:Restored 0 of 1"))).toBe(true);
      expect(sink.notes.some((n) => n.includes("ctrl+z"))).toBe(false);
      expect(sink.notes.some((n) => n.includes("Finder-trashed"))).toBe(false);
      expect(sink.notes.some((n) => n.includes("no recorded origin"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("emptyTrash skips .tfm-info and prunes stale sidecars", async () => {
    const root = sandbox();
    try {
      const homeFiles = path.join(trashDir(process.platform), "files");
      mkdirSync(homeFiles, { recursive: true });
      writeFileSync(path.join(homeFiles, "home.txt"), "h");
      const trashRoot = nativeRoot(root);
      writeFileSync(path.join(trashRoot, "usb.txt"), "u");
      mkdirSync(path.join(trashRoot, ".tfm-info"), { recursive: true });
      writeFileSync(path.join(trashRoot, ".tfm-info", "usb.txt.trashinfo"), "[Trash Info]\nPath=/x/usb.txt\n");
      writeFileSync(path.join(trashRoot, ".tfm-info", "stale.txt.trashinfo"), "[Trash Info]\nPath=/x/stale.txt\n");
      const sink = recordingSink();
      (sink as Record<string, unknown>).trashFilesDirs = () => [homeFiles, trashRoot];
      await makeTrashOps(sink, "darwin").emptyTrash();
      await settleUntil(() => !existsSync(path.join(trashRoot, "usb.txt")));
      expect(existsSync(path.join(trashRoot, "usb.txt"))).toBe(false);
      // the metadata dir is not an item: it survives, holding nothing stale
      expect(existsSync(path.join(trashRoot, ".tfm-info"))).toBe(true);
      expect(existsSync(path.join(trashRoot, ".tfm-info", "usb.txt.trashinfo"))).toBe(false);
      expect(existsSync(path.join(trashRoot, ".tfm-info", "stale.txt.trashinfo"))).toBe(false);
      expect(sink.notes.some((n) => n === "notify:empty:success:Emptied 2 items · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("darwin + XDG_DATA_HOME uses the XDG lane so listing/empty/sidebar agree", async () => {
    const root = sandbox();
    try {
      const src = path.join(root, "xdg.txt");
      writeFileSync(src, "x");
      // the sidebar/empty/count path and the move lane resolve the same root
      expect(trashFilesDir("darwin")).toBe(path.join(trashDir(process.platform), "files"));
      const loc = await xdgTrashMove(src, "darwin");
      expect(loc).toBe(path.join(trashDir(process.platform), "files", "xdg.txt"));
      expect(existsSync(path.join(trashDir(process.platform), "info", "xdg.txt.trashinfo"))).toBe(true);
      expect(await trashOrigPathForFile(loc, "darwin")).toBe(src);
      expect(existsSync(path.join(root, ".Trash"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("deleteForever / emptyTrash", () => {
  test("delete removes files+info without undo batch", async () => {
    const root = sandbox();
    try {
      mkdirSync(path.join(trashDir(process.platform), "files"), { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      writeFileSync(path.join(trashDir(process.platform), "files", "x.txt"), "1");
      writeFileSync(path.join(trashDir(process.platform), "info", "x.txt.trashinfo"), "[Trash Info]\nPath=/tmp/x\n");
      const sink = recordingSink();
      makeTrashOps(sink, "linux").deleteForever([path.join(trashDir(process.platform), "files", "x.txt")]);
      await settleUntil(() => !existsSync(path.join(trashDir(process.platform), "info", "x.txt.trashinfo")));
      expect(existsSync(path.join(trashDir(process.platform), "files", "x.txt"))).toBe(false);
      expect(existsSync(path.join(trashDir(process.platform), "info", "x.txt.trashinfo"))).toBe(false);
      expect(sink.batches.length).toBe(0);
      expect(sink.notes.some((n) => n === "notify:delete:success:Deleted 1 item · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("deleteForever on a non-landing path never deletes a same-basename home trash sidecar", async () => {
    const root = sandbox();
    try {
      // a DIFFERENT trashed file with the same basename lives in home trash:
      // its sidecar is its only restore origin and must survive
      const homeInfo = path.join(trashDir(process.platform), "info");
      mkdirSync(homeInfo, { recursive: true });
      const sidecar = path.join(homeInfo, "same.txt.trashinfo");
      writeFileSync(sidecar, "[Trash Info]\nPath=/orig/same.txt\n");
      const elsewhere = path.join(root, "elsewhere");
      mkdirSync(elsewhere, { recursive: true });
      const stray = path.join(elsewhere, "same.txt");
      writeFileSync(stray, "stray");
      const sink = recordingSink();
      await makeTrashOps(sink, "linux").deleteForever([stray]);
      expect(existsSync(stray)).toBe(false);
      expect(existsSync(sidecar)).toBe(true);
      expect(sink.notes.some((n) => n === "notify:delete:success:Deleted 1 item · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("emptyTrash wipes everything and reports count", async () => {
    const root = sandbox();
    try {
      mkdirSync(path.join(trashDir(process.platform), "files"), { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      writeFileSync(path.join(trashDir(process.platform), "files", "a"), "1");
      writeFileSync(path.join(trashDir(process.platform), "files", "b"), "2");
      const sink = recordingSink();
      makeTrashOps(sink, "linux").emptyTrash();
      await settleUntil(() => !existsSync(path.join(trashDir(process.platform), "files", "a")));
      expect(existsSync(path.join(trashDir(process.platform), "files", "a"))).toBe(false);
      expect(sink.notes.some((n) => n === "notify:empty:success:Emptied 2 items · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("emptyTrash with unreadable dir notifies failure", async () => {
    const root = sandbox();
    try {
      const sink = recordingSink();
      makeTrashOps(sink, "linux").emptyTrash();
      await settleUntil(() => sink.notes.some((n) => n.startsWith("notify:empty failed:error:Could not read trash")));
      expect(sink.notes.some((n) => n.startsWith("notify:empty failed:error:Could not read trash"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("emptyTrash emits the empty event on a cancelled completion", async () => {
    const root = sandbox();
    try {
      const homeFiles = path.join(trashDir(process.platform), "files");
      mkdirSync(homeFiles, { recursive: true });
      writeFileSync(path.join(homeFiles, "a"), "1");
      writeFileSync(path.join(homeFiles, "b"), "2");
      const events: Array<{ op: string; paths: string[] }> = [];
      let cancelled = false;
      let done = 0;
      const driver: NonNullable<TrashOpsSink["deleteProgress"]> = {
        sink: {
          checkpoint: async () => {
            if (cancelled) throw new Error("cancelled");
          },
          paused: () => false,
          cancelled: () => cancelled,
          addBytes: () => {},
          fileDone: () => {
            done++;
            if (done >= 1) cancelled = true;
          },
          setStream: () => {},
          clearStream: () => {},
          repaint: () => {},
        },
        start: () => {},
        cancelled: () => cancelled,
        finish: () => {},
        stop: () => {},
      };
      const sink = recordingSink();
      sink.deleteProgress = driver;
      await makeTrashOps({ ...sink, onEvent: (op, paths) => events.push({ op, paths }) }, "linux").emptyTrash();
      expect(events).toEqual([{ op: "empty", paths: [] }]);
      expect(sink.notes.some((n) => n.startsWith("notify:empty cancelled:info:"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("emptyTrash emits the empty event on a failed completion", async () => {
    const root = sandbox();
    try {
      const homeFiles = path.join(trashDir(process.platform), "files");
      mkdirSync(homeFiles, { recursive: true });
      writeFileSync(path.join(homeFiles, "a"), "1");
      writeFileSync(path.join(homeFiles, "b"), "2");
      const events: Array<{ op: string; paths: string[] }> = [];
      const driver: NonNullable<TrashOpsSink["deleteProgress"]> = {
        sink: {
          checkpoint: async () => {
            throw new Error("boom");
          },
          paused: () => false,
          cancelled: () => false,
          addBytes: () => {},
          fileDone: () => {},
          setStream: () => {},
          clearStream: () => {},
          repaint: () => {},
        },
        start: () => {},
        cancelled: () => false,
        finish: () => {},
        stop: () => {},
      };
      const sink = recordingSink();
      sink.deleteProgress = driver;
      await makeTrashOps({ ...sink, onEvent: (op, paths) => events.push({ op, paths }) }, "linux").emptyTrash();
      expect(events).toEqual([{ op: "empty", paths: [] }]);
      expect(sink.notes.some((n) => n.startsWith("notify:empty failed:error:Emptied 0 of 2"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("makeTrashConfirms", () => {
  type Confirmed = { message: string; yesLabel: string; danger?: boolean };
  const mkEnv = () => {
    const asked: Confirmed[] = [];
    const fired: string[] = [];
    let onYes: (() => void) | null = null;
    const confirms = makeTrashConfirms(
      {
        confirm: (message, yesLabel, cb, danger) => {
          asked.push({ message, yesLabel, danger });
          onYes = cb;
        },
        emptyTrash: () => {
          fired.push("empty");
        },
        deleteForever: (paths) => {
          fired.push(`delete:${paths.join(",")}`);
        },
      },
      "linux",
    );
    return { asked, fired, confirms, runYes: () => onYes?.() };
  };

  test("empty-trash prompt names the count, exact verb and danger flag", async () => {
    const root = sandbox();
    try {
      mkdirSync(path.join(trashDir(process.platform), "files"), { recursive: true });
      writeFileSync(path.join(trashDir(process.platform), "files", "a"), "1");
      writeFileSync(path.join(trashDir(process.platform), "files", "b"), "2");
      const { asked, confirms, runYes, fired } = mkEnv();
      await confirms.confirmEmptyTrash();
      expect(asked[0]).toEqual({
        message: "Empty Trash (2 items)? This cannot be undone.",
        yesLabel: "Empty Trash",
        danger: true,
      });
      runYes();
      expect(fired).toEqual(["empty"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("empty-trash prompt omits the count when the trash is unreadable", async () => {
    const root = sandbox();
    try {
      const { asked, confirms } = mkEnv();
      await confirms.confirmEmptyTrash();
      expect(asked[0]!.message).toBe("Empty Trash? This cannot be undone.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("delete-forever prompt pluralizes and carries the paths into the action", () => {
    const { asked, confirms, runYes, fired } = mkEnv();
    confirms.confirmDeleteForever(["/t/a"]);
    expect(asked[0]!.message).toBe("Permanently delete 1 item? This cannot be undone.");
    expect(asked[0]!.yesLabel).toBe("Delete permanently");
    expect(asked[0]!.danger).toBe(true);
    runYes();
    expect(fired).toEqual(["delete:/t/a"]);

    confirms.confirmDeleteForever(["/t/a", "/t/b"]);
    expect(asked[1]!.message).toBe("Permanently delete 2 items? This cannot be undone.");
    runYes();
    expect(fired).toEqual(["delete:/t/a", "delete:/t/a,/t/b"]);
  });

  test("nothing happens until the user confirms (onYes not auto-invoked)", () => {
    const { confirms, fired } = mkEnv();
    confirms.confirmEmptyTrash();
    confirms.confirmDeleteForever(["/x"]);
    expect(fired).toEqual([]);
  });
});

describe("delete progress driver", () => {
  const W = (p: string, s = "x") => {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, s);
  };

  // the real wiring maps the driver onto prog+toast; here it records the
  // driver contract and its sink drives the real rmTreeProgress engine
  const fakeDriver = (opts: { cancelAfterFiles?: number } = {}) => {
    const calls: string[] = [];
    let cancelled = false;
    let done = 0;
    const driver: NonNullable<TrashOpsSink["deleteProgress"]> = {
      sink: {
        checkpoint: async () => {
          if (cancelled) throw new Error("cancelled");
        },
        paused: () => false,
        cancelled: () => cancelled,
        addBytes: () => {},
        fileDone: () => {
          done++;
          if (opts.cancelAfterFiles !== undefined && done >= opts.cancelAfterFiles) cancelled = true;
        },
        setStream: () => {},
        clearStream: () => {},
        repaint: () => {},
      },
      // mimic the wiring start (src/wiring/fileops.ts): resets cancelled,
      // which is what clears a stale cancel from a previous operation
      start: (files, bytes) => {
        calls.push(`start:${files}:${bytes}`);
        cancelled = false;
      },
      cancelled: () => cancelled,
      finish: (msg) => calls.push(`finish:${msg}`),
      stop: () => calls.push("stop"),
    };
    return {
      driver,
      calls,
      files: () => done,
      setCancelled: (v: boolean) => {
        cancelled = v;
      },
    };
  };

  test("deleteForever pre-scans totals, streams the engine, finishes the toast", async () => {
    const root = sandbox();
    try {
      const tree = path.join(root, "tree");
      W(path.join(tree, "a.txt"), "AAA");
      W(path.join(tree, "sub", "b.txt"), "BB");
      const sink = recordingSink();
      const p = fakeDriver();
      sink.deleteProgress = p.driver;
      makeTrashOps(sink, "linux").deleteForever([tree]);
      await settleUntil(() => p.calls.includes("stop"));
      expect(existsSync(tree)).toBe(false);
      expect(p.calls).toContain("start:2:5");
      expect(p.calls).toContain("finish:✓ Deleted 1");
      expect(sink.notes.some((n) => n === "notify:delete:success:Deleted 1 item · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cancel stops mid-tree, reports the partial removal, keeps what's left", async () => {
    const root = sandbox();
    try {
      const tree = path.join(root, "tree");
      W(path.join(tree, "a.txt"), "A");
      W(path.join(tree, "b.txt"), "B");
      W(path.join(tree, "c.txt"), "C");
      const sink = recordingSink();
      const p = fakeDriver({ cancelAfterFiles: 1 });
      sink.deleteProgress = p.driver;
      makeTrashOps(sink, "linux").deleteForever([tree]);
      await settleUntil(() => p.calls.includes("stop"));
      expect(existsSync(tree)).toBe(true);
      expect(p.files()).toBe(1);
      expect(p.calls).toContain("finish:✗ Delete cancelled");
      expect(sink.notes.some((n) => n === "notify:delete cancelled:info:Delete cancelled · 0 of 1 removed")).toBe(true);
      expect(sink.batches.length).toBe(0); // irreversible by design
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("deleteForever streams scan counting feedback before totals land", async () => {
    const root = sandbox();
    try {
      const tree = path.join(root, "tree");
      // 250 files: scanTree onTick fires every 100 files, so a counting
      // driver must see ticks before start even on a fast disk
      for (let i = 0; i < 250; i++) W(path.join(tree, `f${i}.txt`), "x");
      const sink = recordingSink();
      const p = fakeDriver();
      const counting: number[] = [];
      const order: string[] = [];
      (p.driver as { counting?: (n: number) => void }).counting = (n: number) => {
        counting.push(n);
        order.push(`counting:${n}`);
      };
      const origStart = p.driver.start;
      p.driver.start = (files, bytes) => {
        order.push(`start:${files}`);
        origStart(files, bytes);
      };
      sink.deleteProgress = p.driver;
      makeTrashOps(sink, "linux").deleteForever([tree]);
      await settleUntil(() => p.calls.includes("stop"));
      expect(existsSync(tree)).toBe(false);
      // counting ticks arrive before the honest totals
      expect(counting.length).toBeGreaterThan(0);
      expect(order[0]).toMatch(/^counting:/);
      expect(order).toContain("start:250");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cancel during the pre-scan aborts deleteForever before any deletion", async () => {
    const root = sandbox();
    try {
      const tree = path.join(root, "tree");
      // 250 files: scanTree ticks counting every 100 files, first tick cancels
      for (let i = 0; i < 250; i++) W(path.join(tree, `f${i}.txt`), "x");
      const sink = recordingSink();
      const p = fakeDriver();
      (p.driver as { counting?: (n: number) => void }).counting = () => p.setCancelled(true);
      sink.deleteProgress = p.driver;
      makeTrashOps(sink, "linux").deleteForever([tree]);
      await settleUntil(() => p.calls.includes("stop"));
      expect(existsSync(tree)).toBe(true);
      expect(p.files()).toBe(0);
      // start never ran, so its cancelled-reset could not resurrect the delete
      expect(p.calls.some((c) => c.startsWith("start:"))).toBe(false);
      expect(p.calls).toContain("finish:✗ Delete cancelled");
      expect(sink.notes.some((n) => n === "notify:delete cancelled:info:Delete cancelled · 0 of 1 removed")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cancel during the pre-scan aborts emptyTrash before any deletion", async () => {
    const root = sandbox();
    try {
      const homeFiles = path.join(trashDir(process.platform), "files");
      const tree = path.join(homeFiles, "tree");
      for (let i = 0; i < 250; i++) W(path.join(tree, `f${i}.txt`), "x");
      const sink = recordingSink();
      const p = fakeDriver();
      (p.driver as { counting?: (n: number) => void }).counting = () => p.setCancelled(true);
      sink.deleteProgress = p.driver;
      await makeTrashOps(sink, "linux").emptyTrash();
      expect(existsSync(tree)).toBe(true);
      expect(p.files()).toBe(0);
      expect(p.calls.some((c) => c.startsWith("start:"))).toBe(false);
      expect(p.calls).toContain("finish:✗ Delete cancelled");
      expect(sink.notes.some((n) => n === "notify:empty cancelled:info:Empty cancelled · 0 of 1 removed")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stale cancel set before the scan is cleared by start and does not abort", async () => {
    const root = sandbox();
    try {
      const tree = path.join(root, "tree");
      W(path.join(tree, "a.txt"), "A");
      const sink = recordingSink();
      const p = fakeDriver();
      p.setCancelled(true); // left over from a previous operation
      sink.deleteProgress = p.driver;
      makeTrashOps(sink, "linux").deleteForever([tree]);
      await settleUntil(() => p.calls.includes("stop"));
      expect(existsSync(tree)).toBe(false);
      expect(p.calls.some((c) => c.startsWith("start:"))).toBe(true);
      expect(sink.notes.some((n) => n === "notify:delete:success:Deleted 1 item · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("emptyTrash streams through the same driver", async () => {
    const root = sandbox();
    try {
      mkdirSync(path.join(trashDir(process.platform), "files"), { recursive: true });
      mkdirSync(path.join(trashDir(process.platform), "info"), { recursive: true });
      writeFileSync(path.join(trashDir(process.platform), "files", "a"), "1");
      writeFileSync(path.join(trashDir(process.platform), "files", "b"), "2");
      const sink = recordingSink();
      const p = fakeDriver();
      sink.deleteProgress = p.driver;
      makeTrashOps(sink, "linux").emptyTrash();
      await settleUntil(() => p.calls.includes("stop"));
      expect(p.calls).toContain("start:2:2");
      expect(p.calls).toContain("finish:✓ Emptied 2");
      expect(sink.notes.some((n) => n === "notify:empty:success:Emptied 2 items · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("trash pre-op veto", () => {
  test("a beforeFileOp hook blocks trashing; the file stays put", async () => {
    const root = sandbox();
    const { sharedPluginHooks } = await import("../lib/plugin-hooks");
    const off = sharedPluginHooks().onBeforeFileOp((p) =>
      p.op === "trash" ? { skip: true, reason: "nope" } : undefined,
    );
    try {
      const file = path.join(root, "keep.txt");
      writeFileSync(file, "keep");
      const sink = recordingSink();
      makeTrashOps(sink, "linux").trashPaths([file]);
      await settleUntil(() => sink.notes.length > 0);
      expect(existsSync(file)).toBe(true);
      expect(sink.notes.some((n) => n === "notify:blocked:info:Blocked by plugin: nope")).toBe(true);
      expect(sink.notes.some((n) => n.startsWith("notify:blocked:"))).toBe(true);
      expect(sink.batches.length).toBe(0);
    } finally {
      off();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("trashPaths network guard", () => {
  test("refuses a gvfs path instead of writing a bogus local .trashinfo", async () => {
    const oldRuntime = process.env.XDG_RUNTIME_DIR;
    const root = sandbox();
    process.env.XDG_RUNTIME_DIR = "/run/user/4242";
    try {
      const sink = recordingSink();
      const ops = makeTrashOps(sink, "linux");
      await ops.trashPaths(["/run/user/4242/gvfs/sftp:host=x,user=y/doomed.txt"]);
      expect(sink.batches.length).toBe(0);
      expect(sink.notes.some((n) => n.includes("Trash isn't available on network locations"))).toBe(true);
    } finally {
      if (oldRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = oldRuntime;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// chmod-based permission tests never fail as uid 0 (root bypasses
// file perms), so the whole block is skipped there with a reason.
// Also Linux-only: the fake sudoExec models `sudo -n rm -rf` which is
// Linux-specific; macOS uses different privilege escalation.
const describeNonRoot = process.getuid?.() === 0 || process.platform !== "linux" ? describe.skip : describe;
describeNonRoot("sudo escalation (linux)", () => {
  // fake sudoExec: lift write on operand parents during exec (rm needs the
  // containing dir), restoring exact modes after — models root without sudo
  const seenArgv: string[][] = [];
  const fakeSudoExec = async (argv: string[]) => {
    seenArgv.push(argv);
    const rest = (argv as string[]).slice(2);
    const { chmodSync, statSync } = await import("node:fs");
    const lifted: Array<[string, number]> = [];
    const dashIdx = rest.indexOf("--");
    if (dashIdx >= 0) {
      for (const operand of rest.slice(dashIdx + 1)) {
        const parent = path.dirname(operand);
        try {
          if (!existsSync(parent)) continue;
          const mode = statSync(parent).mode & 0o777;
          if (!(mode & 0o200) && !lifted.some(([p]) => p === parent)) {
            lifted.push([parent, mode]);
            chmodSync(parent, mode | 0o700);
          }
        } catch {}
      }
    }
    try {
      const proc = Bun.spawn(rest, { stdout: "ignore", stderr: "pipe" });
      const err = await new Response(proc.stderr).text();
      await proc.exited;
      return { status: proc.exitCode, stderr: err };
    } finally {
      for (const [p, mode] of lifted) {
        try {
          if (existsSync(p)) chmodSync(p, mode);
        } catch {}
      }
    }
  };
  test("deleteForever in read-only dir fails plain, succeeds with sudo fake", async () => {
    const root = sandbox();
    try {
      const { chmodSync } = await import("node:fs");
      const dir = path.join(root, "locked");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "victim.txt"), "x");
      chmodSync(dir, 0o555);

      const plain = recordingSink();
      await makeTrashOps(plain, "linux").deleteForever([path.join(dir, "victim.txt")]);
      expect(plain.notes.some((n) => n.includes("FAILED") && n.includes("permission denied"))).toBe(true);
      expect(existsSync(path.join(dir, "victim.txt"))).toBe(true);

      let gates = 0;
      const esc = recordingSink();
      (esc as Record<string, unknown>).ensureSudo = async () => {
        gates++;
        return true;
      };
      (esc as Record<string, unknown>).sudoExec = fakeSudoExec;
      await makeTrashOps(esc, "linux").deleteForever([path.join(dir, "victim.txt")]);
      expect(gates).toBe(1);
      chmodSync(dir, 0o755);
      expect(existsSync(path.join(dir, "victim.txt"))).toBe(false);
      expect(esc.notes.some((n) => n.includes("Deleted 1 item") && n.includes("cannot be undone"))).toBe(true);
      const rms = seenArgv.filter((a) => a[2] === "rm");
      expect(rms.length).toBe(1);
      expect(rms[0]!.slice(0, 5).join(" ")).toBe("sudo -n rm -rf --");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("emptyTrash removes privileged entries via sudo with one gate", async () => {
    const root = sandbox();
    try {
      const { chmodSync } = await import("node:fs");
      // seed the sandboxed trash directly: info/ readable, files/ locked
      const filesDir = path.join(root, "data", "Trash", "files");
      const infoDir = path.join(root, "data", "Trash", "info");
      mkdirSync(filesDir, { recursive: true });
      mkdirSync(infoDir, { recursive: true });
      writeFileSync(path.join(filesDir, "stuck.txt"), "x");
      writeFileSync(
        path.join(infoDir, "stuck.txt.trashinfo"),
        `[Trash Info]\nPath=${path.join(root, "stuck.txt")}\nDeletionDate=2026-01-01T00:00:00Z\n`,
      );
      chmodSync(filesDir, 0o555);

      const esc = recordingSink();
      let gates = 0;
      (esc as Record<string, unknown>).ensureSudo = async () => {
        gates++;
        return true;
      };
      (esc as Record<string, unknown>).sudoExec = fakeSudoExec;
      await makeTrashOps(esc, "linux").emptyTrash();
      expect(gates).toBe(1);
      chmodSync(filesDir, 0o755);
      expect(existsSync(path.join(filesDir, "stuck.txt"))).toBe(false);
      expect(esc.notes.some((n) => n.includes("Emptied 1 item"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("trash and restore never escalate: gate stays untouched on permission failure", async () => {
    const root = sandbox();
    const { chmodSync } = await import("node:fs");
    const dir = path.join(root, "locked");
    try {
      // trashPaths on a root-owned-style file: lock the containing dir so the
      // move fails, with a gate that throws if anyone calls it
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "doomed.txt"), "bye");
      chmodSync(dir, 0o555);

      const sink = recordingSink();
      (sink as Record<string, unknown>).ensureSudo = async (): Promise<boolean> => {
        throw new Error("trash must never ask for sudo");
      };
      // unhandled rejections surface as test failures; callers use .catch
      await makeTrashOps(sink, "linux").trashPaths([path.join(dir, "doomed.txt")]);
      expect(sink.notes.some((n) => n.includes("FAILED") && n.includes("permission denied"))).toBe(true);
      expect(existsSync(path.join(dir, "doomed.txt"))).toBe(true);

      // restore: seed a trash entry whose original dir is locked
      const filesDir = path.join(root, "data", "Trash", "files");
      const infoDir = path.join(root, "data", "Trash", "info");
      mkdirSync(filesDir, { recursive: true });
      mkdirSync(infoDir, { recursive: true });
      const target = path.join(dir, "back.txt");
      writeFileSync(path.join(filesDir, "back.txt"), "data");
      writeFileSync(
        path.join(infoDir, "back.txt.trashinfo"),
        `[Trash Info]\nPath=${target}\nDeletionDate=2026-01-01T00:00:00Z\n`,
      );
      const sink2 = recordingSink();
      (sink2 as Record<string, unknown>).ensureSudo = async (): Promise<boolean> => {
        throw new Error("restore must never ask for sudo");
      };
      await makeTrashOps(sink2, "linux").restoreFromTrash([path.join(filesDir, "back.txt")]);
      expect(sink2.notes.some((n) => n.includes("FAILED") && n.includes("permission denied"))).toBe(true);
      expect(existsSync(path.join(filesDir, "back.txt"))).toBe(true);
    } finally {
      try {
        chmodSync(dir, 0o755);
      } catch {}
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("emptyTrash per-mount coverage", () => {
  test("empties mounted per-mount trashes alongside home", async () => {
    const root = sandbox();
    try {
      const homeFiles = path.join(trashDir(process.platform), "files");
      const homeInfo = path.join(trashDir(process.platform), "info");
      mkdirSync(homeFiles, { recursive: true });
      mkdirSync(homeInfo, { recursive: true });
      writeFileSync(path.join(homeFiles, "h.txt"), "home");
      writeFileSync(path.join(homeInfo, "h.txt.trashinfo"), "[Trash Info]\nPath=/x/h.txt\n");
      const mnt = path.join(root, "mnt");
      mkdirSync(path.join(mnt, "files"), { recursive: true });
      mkdirSync(path.join(mnt, "info"), { recursive: true });
      writeFileSync(path.join(mnt, "files", "u.txt"), "usb");
      writeFileSync(path.join(mnt, "info", "u.txt.trashinfo"), "[Trash Info]\nPath=/mnt/u.txt\n");
      const sink = recordingSink();
      (sink as Record<string, unknown>).trashFilesDirs = () => [homeFiles, path.join(mnt, "files")];
      await makeTrashOps(sink, "linux").emptyTrash();
      await settleUntil(() => !existsSync(path.join(mnt, "files", "u.txt")));
      expect(existsSync(path.join(homeFiles, "h.txt"))).toBe(false);
      expect(existsSync(path.join(mnt, "files", "u.txt"))).toBe(false);
      expect(existsSync(path.join(mnt, "info", "u.txt.trashinfo"))).toBe(false);
      expect(sink.notes.some((n) => n === "notify:empty:success:Emptied 2 items · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unreadable extra root does not block emptying home", async () => {
    const root = sandbox();
    try {
      const homeFiles = path.join(trashDir(process.platform), "files");
      mkdirSync(homeFiles, { recursive: true });
      writeFileSync(path.join(homeFiles, "h.txt"), "home");
      const sink = recordingSink();
      (sink as Record<string, unknown>).trashFilesDirs = () => [homeFiles, path.join(root, "no-such-mount", "files")];
      await makeTrashOps(sink, "linux").emptyTrash();
      await settleUntil(() => !existsSync(path.join(homeFiles, "h.txt")));
      expect(sink.notes.some((n) => n === "notify:empty:success:Emptied 1 item · cannot be undone")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("non-rejecting op contract", () => {
  test("a throwing notify sink never rejects the returned promise", async () => {
    const root = sandbox();
    try {
      const file = path.join(root, "doomed.txt");
      writeFileSync(file, "bye");
      const sink = recordingSink();
      sink.notify = () => {
        throw new Error("toast gone");
      };
      // must resolve (outcomes go to the sink / log, never to the caller)
      await makeTrashOps(sink, "linux").trashPaths([file]);
      expect(existsSync(path.join(trashDir(process.platform), "files", "doomed.txt"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
