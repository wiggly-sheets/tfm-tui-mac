import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createRemoteStaging,
  dedupeStagedName,
  exceedsMaxBytes,
  safeEntryName,
  DROP_TOO_LARGE,
  REMOTE_DROP_MAX_BYTES,
} from "./remote-drop";

describe("remote-drop helpers", () => {
  test("safeEntryName rejects traversal and null", () => {
    expect(safeEntryName("a.txt")).toBe("a.txt");
    expect(safeEntryName("../x")).toBe("x");
    expect(safeEntryName("/x/y.txt")).toBe("y.txt");
    expect(safeEntryName(".")).toBeNull();
    expect(safeEntryName("..")).toBeNull();
    expect(safeEntryName("")).toBeNull();
    expect(safeEntryName("a\0b")).toBeNull();
  });

  test("exceedsMaxBytes is the shared predicate", () => {
    expect(exceedsMaxBytes(5, 5, 10)).toBe(false);
    expect(exceedsMaxBytes(5, 6, 10)).toBe(true);
    expect(exceedsMaxBytes(0, 0, REMOTE_DROP_MAX_BYTES)).toBe(false);
  });

  test("dedupeStagedName keeps dangling symlinks occupying names", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-rd-"));
    try {
      const link = path.join(dir, "x");
      symlinkSync("missing-target", link);
      expect(dedupeStagedName(dir, "x")).not.toBe(path.join(dir, "x"));
      expect(dedupeStagedName(dir, "x")).toContain("(copy)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createRemoteStaging disposes idempotently", () => {
    const st = createRemoteStaging({ fetchChild: async () => {}, releaseDir: () => {} });
    const d = st.dir;
    expect(existsSync(d)).toBe(true);
    st.dispose();
    expect(existsSync(d)).toBe(false);
    st.dispose(); // no throw
  });

  test("cap throws DROP_TOO_LARGE", async () => {
    const st = createRemoteStaging({ maxBytes: () => 4, fetchChild: async () => {}, releaseDir: () => {} });
    try {
      await expect(st.stage(Buffer.from("12345"), 0, path.join(st.dir, "f"))).rejects.toThrow(DROP_TOO_LARGE);
    } finally {
      st.dispose();
    }
  });

  test("symlink escape is rejected", async () => {
    const st = createRemoteStaging({ fetchChild: async () => {}, releaseDir: () => {} });
    try {
      await expect(st.stage(Buffer.from("/etc/shadow"), 1, path.join(st.dir, "l"))).rejects.toThrow(
        /bad symlink target/,
      );
    } finally {
      st.dispose();
    }
  });

  test("nested symlink target resolves against the link's dir, not the staging root", async () => {
    const st = createRemoteStaging({ fetchChild: async () => {}, releaseDir: () => {} });
    try {
      const sub = path.join(st.dir, "sub");
      mkdirSync(sub);
      // ../shared/file from staging/sub/link lands at staging/shared/file —
      // inside staging, even though it escapes sub/ itself
      await st.stage(Buffer.from("../shared/file"), 1, path.join(sub, "link"));
      expect(readlinkSync(path.join(sub, "link"))).toBe("../shared/file");
      // ../../escape from sub/link leaves staging entirely — rejected, no link created
      await expect(st.stage(Buffer.from("../../escape"), 1, path.join(sub, "bad"))).rejects.toThrow(
        /bad symlink target/,
      );
      expect(existsSync(path.join(sub, "bad"))).toBe(false);
    } finally {
      st.dispose();
    }
  });

  test("in-root ..notes target is accepted; ../ from the root still escapes", async () => {
    const st = createRemoteStaging({ fetchChild: async () => {}, releaseDir: () => {} });
    try {
      await st.stage(Buffer.from("..notes"), 1, path.join(st.dir, "link"));
      expect(readlinkSync(path.join(st.dir, "link"))).toBe("..notes");
      await expect(st.stage(Buffer.from("../escape"), 1, path.join(st.dir, "bad"))).rejects.toThrow(
        /bad symlink target/,
      );
      expect(existsSync(path.join(st.dir, "bad"))).toBe(false);
    } finally {
      st.dispose();
    }
  });

  test("dir staging calls fetchChild then releaseDir", async () => {
    const calls: string[] = [];
    const st = createRemoteStaging({
      fetchChild: async (handle, num, dest) => {
        calls.push(`fetch:${handle}:${num}:${path.basename(dest)}`);
      },
      releaseDir: (handle) => calls.push(`release:${handle}`),
    });
    try {
      const listing = Buffer.from("a.txt\0b.txt", "utf8");
      await st.stage(listing, 7, path.join(st.dir, "d"));
      expect(calls).toEqual(["fetch:7:1:a.txt", "fetch:7:2:b.txt", "release:7"]);
    } finally {
      st.dispose();
    }
  });
});
