import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runJsArchive } from "./archive-js";

// Deadline rechecks at the heavy-tail gates: a pause (or the last entry)
// that spans the timeout must fail code 2 unwritten, never fall through to
// serialize/finalize and land the archive as code 0. The deadline is
// wall-clock only (no injection seam in ArchiveRunOpts), so each test lets
// a tiny walk finish well inside the budget, then holds the gate open past
// it — the same sleep-past-deadline pattern as archive.test.ts.
const TIMEOUT_MS = 300;
const PAST_DEADLINE_MS = 600;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const seedDir = (files: string[]): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jsdeadline-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  for (const f of files) writeFileSync(path.join(dir, "src", f), "x".repeat(100));
  return dir;
};

// Zip-extract fixtures: two regular files (a.txt emitted before the held
// pause, b.txt after it), or one regular file plus a symlink built through
// the js zip compress lane (fflate's zipSync drops symlink attrs).
const seedExtractZip = async (dir: string, withLink: boolean): Promise<string> => {
  const arch = path.join(dir, "in.zip");
  if (!withLink) {
    const { zipSync } = await import("fflate");
    writeFileSync(
      arch,
      Buffer.from(
        zipSync({
          "a.txt": new TextEncoder().encode("hello"),
          "b.txt": new TextEncoder().encode("world"),
        }),
      ),
    );
    return arch;
  }
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "a.txt"), "hello");
  symlinkSync("a.txt", path.join(dir, "src", "link"));
  const made = await runJsArchive({ op: "compress", fmt: "zip", outFile: arch, names: ["src"], parent: dir }, {});
  if (made.code !== 0) throw new Error(`fixture zip failed: ${made.stderr}`);
  return arch;
};

describe("js compress deadline at the heavy-tail gate", () => {
  test("tar lane: expiry during the post-walk pause fails instead of writing", async () => {
    const dir = seedDir(["a.txt"]);
    try {
      const out = path.join(dir, "out.tar.gz");
      let lines = 0;
      let held = false;
      const res = await runJsArchive(
        { op: "compress", fmt: "tar.gz", outFile: out, names: ["src"], parent: dir },
        {
          timeoutMs: TIMEOUT_MS,
          onLine: () => lines++,
          // lines===2 (dir + its only file emitted) means the walk is done:
          // this pauseGate call is the final pre-serialize gate. Hold it past
          // the deadline so only the post-pause recheck can catch expiry.
          pauseGate: async () => {
            if (lines >= 2 && !held) {
              held = true;
              await sleep(PAST_DEADLINE_MS);
            }
          },
        },
      );
      expect(held).toBe(true);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("timed out");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("zip lane: expiry during the last entry fails before zip.end()", async () => {
    const dir = seedDir(["a.txt", "b.txt", "c.txt"]);
    try {
      const out = path.join(dir, "out.zip");
      let lines = 0;
      let held = false;
      const res = await runJsArchive(
        { op: "compress", fmt: "zip", outFile: out, names: ["src"], parent: dir },
        {
          timeoutMs: TIMEOUT_MS,
          onLine: () => lines++,
          // lines===3 (src, plus two files emitted) means the next
          // pauseGate precedes the last entry: expiry inside it has no
          // later walk poll, so only a pre-finalize recheck can catch it.
          pauseGate: async () => {
            if (lines >= 3 && !held) {
              held = true;
              await sleep(PAST_DEADLINE_MS);
            }
          },
        },
      );
      expect(held).toBe(true);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("timed out");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("js compress cancel at the heavy-tail gate", () => {
  test("tar lane: cancel during the post-walk pause does not start the serialize tail", async () => {
    const dir = seedDir(["a.txt"]);
    try {
      const out = path.join(dir, "out.tar.gz");
      let lines = 0;
      let cancelled = false;
      const res = await runJsArchive(
        { op: "compress", fmt: "tar.gz", outFile: out, names: ["src"], parent: dir },
        {
          isCancelled: () => cancelled,
          onLine: () => lines++,
          // lines===2 (dir + its only file emitted) means the walk is done:
          // this pauseGate call is the final pre-serialize gate. Cancel
          // lands inside it, so only the post-pause recheck can stop the
          // heavy tail from starting (code 0 alone cannot prove it — the
          // unwritten out file is the decisive assertion).
          pauseGate: async () => {
            if (lines >= 2) cancelled = true;
          },
        },
      );
      expect(cancelled).toBe(true);
      expect(res).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("zip lane: cancel during the pause before the last entry does not start zip.end()", async () => {
    const dir = seedDir(["a.txt", "b.txt", "c.txt"]);
    try {
      const out = path.join(dir, "out.zip");
      let lines = 0;
      let cancelled = false;
      const res = await runJsArchive(
        { op: "compress", fmt: "zip", outFile: out, names: ["src"], parent: dir },
        {
          isCancelled: () => cancelled,
          onLine: () => lines++,
          // lines===3 (src, plus two files emitted) means the next
          // pauseGate precedes the last entry: cancel lands inside it, so
          // only the post-pause recheck stops the walk before the
          // finalizing tail (the unwritten out file proves zip.end() and
          // its write callback never ran).
          pauseGate: async () => {
            if (lines >= 3) cancelled = true;
          },
        },
      );
      expect(cancelled).toBe(true);
      expect(res).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("js zip extract deadline/cancel at the post-pause recheck", () => {
  test("regular pass: expiry during the pause before b.txt fails unwritten", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jsdeadline-"));
    try {
      const arch = await seedExtractZip(dir, false);
      const stage = path.join(dir, "stage");
      mkdirSync(stage, { recursive: true });
      let lines = 0;
      let held = false;
      const res = await runJsArchive(
        { op: "extract", fmt: "zip", file: arch, destDir: stage },
        {
          timeoutMs: TIMEOUT_MS,
          onLine: () => lines++,
          // lines===1 (a.txt emitted) means the next pauseGate precedes
          // b.txt: hold it past the deadline so only the post-pause recheck
          // can stop b.txt from being written.
          pauseGate: async () => {
            if (lines >= 1 && !held) {
              held = true;
              await sleep(PAST_DEADLINE_MS);
            }
          },
        },
      );
      expect(held).toBe(true);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("timed out");
      expect(existsSync(path.join(stage, "a.txt"))).toBe(true);
      expect(existsSync(path.join(stage, "b.txt"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regular pass: cancel during the pause before b.txt stops unwritten", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jsdeadline-"));
    try {
      const arch = await seedExtractZip(dir, false);
      const stage = path.join(dir, "stage");
      mkdirSync(stage, { recursive: true });
      let lines = 0;
      let cancelled = false;
      const res = await runJsArchive(
        { op: "extract", fmt: "zip", file: arch, destDir: stage },
        {
          isCancelled: () => cancelled,
          onLine: () => lines++,
          // lines===1 (a.txt emitted) means the next pauseGate precedes
          // b.txt: cancel lands inside it, so only the post-pause recheck
          // can stop b.txt from being written.
          pauseGate: async () => {
            if (lines >= 1) cancelled = true;
          },
        },
      );
      expect(cancelled).toBe(true);
      expect(res).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(existsSync(path.join(stage, "a.txt"))).toBe(true);
      expect(existsSync(path.join(stage, "b.txt"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("symlink pass: expiry during the pause before the link fails unwritten", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jsdeadline-"));
    try {
      const arch = await seedExtractZip(dir, true);
      const stage = path.join(dir, "stage");
      mkdirSync(stage, { recursive: true });
      let lines = 0;
      let held = false;
      const res = await runJsArchive(
        { op: "extract", fmt: "zip", file: arch, destDir: stage },
        {
          timeoutMs: TIMEOUT_MS,
          onLine: () => lines++,
          // The regular pass emits src/ and src/a.txt (lines===2); the next
          // pauseGate precedes the symlink entry in the second pass. Hold
          // it past the deadline so only that pass's post-pause recheck can
          // stop the link from being written.
          pauseGate: async () => {
            if (lines >= 2 && !held) {
              held = true;
              await sleep(PAST_DEADLINE_MS);
            }
          },
        },
      );
      expect(held).toBe(true);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("timed out");
      expect(existsSync(path.join(stage, "src", "a.txt"))).toBe(true);
      expect(existsSync(path.join(stage, "src", "link"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("symlink pass: cancel during the pause before the link stops unwritten", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jsdeadline-"));
    try {
      const arch = await seedExtractZip(dir, true);
      const stage = path.join(dir, "stage");
      mkdirSync(stage, { recursive: true });
      let lines = 0;
      let cancelled = false;
      const res = await runJsArchive(
        { op: "extract", fmt: "zip", file: arch, destDir: stage },
        {
          isCancelled: () => cancelled,
          onLine: () => lines++,
          // Regular pass emitted src/ and src/a.txt (lines===2); the next
          // pauseGate precedes the symlink entry. Cancel lands inside it,
          // so only the second pass's post-pause recheck can stop the link.
          pauseGate: async () => {
            if (lines >= 2) cancelled = true;
          },
        },
      );
      expect(cancelled).toBe(true);
      expect(res).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(existsSync(path.join(stage, "src", "a.txt"))).toBe(true);
      expect(existsSync(path.join(stage, "src", "link"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
