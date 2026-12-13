import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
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

// Non-regular files (char device size 0, FIFO, dangling link) must never reach
// Bun.file().bytes(): a FIFO read blocks forever and wedges the serial queue.
// Every call races a timeout so a pre-gate hang is a red failure, not a stuck
// runner; post-gate each resolves promptly in the lane's code-2 shape.
const settleWithin = async <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> =>
  Promise.race([p, new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms))]);
const mkFifoFile = (p: string): boolean => {
  if (!Bun.which("mkfifo")) return false;
  execSync(`mkfifo ${JSON.stringify(p)}`);
  return true;
};
const seedFifoTree = (dir: string): boolean => {
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "a.txt"), "hello");
  return mkFifoFile(path.join(dir, "src", "pipe"));
};

describe("js extract: non-regular container refused before read", () => {
  test("/dev/null fails code 2 cannot-read for tar, tar.gz and zip (pre-gate: parse errors after a read)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jsdevnull-"));
    try {
      const stage = path.join(dir, "stage");
      mkdirSync(stage, { recursive: true });
      for (const fmt of ["tar", "tar.gz", "zip"] as const) {
        const res = await settleWithin(
          runJsArchive({ op: "extract", fmt, file: "/dev/null", destDir: stage }, {}),
          2000,
        );
        expect(res).not.toBe("timeout");
        if (res === "timeout") continue;
        expect(res.code).toBe(2);
        expect(res.stderr).toBe("cannot read /dev/null");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a FIFO container refuses promptly instead of blocking on the read", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jsfifocont-"));
    try {
      const fifo = path.join(dir, "a.tar");
      if (!mkFifoFile(fifo)) return;
      const stage = path.join(dir, "stage");
      mkdirSync(stage, { recursive: true });
      const res = await settleWithin(runJsArchive({ op: "extract", fmt: "tar", file: fifo, destDir: stage }, {}), 2000);
      expect(res).not.toBe("timeout");
      if (res === "timeout") return;
      expect(res.code).toBe(2);
      expect(res.stderr).toBe(`cannot read ${fifo}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("js compress: non-regular source nodes fail loudly before read", () => {
  test("tar lane: a FIFO in the tree fails code 2 fast, naming the node, unwritten", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jstarfifo-"));
    try {
      if (!seedFifoTree(dir)) return;
      const out = path.join(dir, "out.tar.gz");
      const res = await settleWithin(
        runJsArchive({ op: "compress", fmt: "tar.gz", outFile: out, names: ["src"], parent: dir }, {}),
        3000,
      );
      expect(res).not.toBe("timeout");
      if (res === "timeout") return;
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("pipe");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("zip lane: a FIFO in the tree fails code 2 fast, naming the node, unwritten", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jszipfifo-"));
    try {
      if (!seedFifoTree(dir)) return;
      const out = path.join(dir, "out.zip");
      const res = await settleWithin(
        runJsArchive({ op: "compress", fmt: "zip", outFile: out, names: ["src"], parent: dir }, {}),
        3000,
      );
      expect(res).not.toBe("timeout");
      if (res === "timeout") return;
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("pipe");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tar lane: a symlink to a device fails the same way (follow-stat)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jstardevlink-"));
    try {
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, "src", "a.txt"), "hello");
      symlinkSync("/dev/null", path.join(dir, "src", "devlink"));
      const out = path.join(dir, "out.tar.gz");
      const res = await settleWithin(
        runJsArchive({ op: "compress", fmt: "tar.gz", outFile: out, names: ["src"], parent: dir }, {}),
        3000,
      );
      expect(res).not.toBe("timeout");
      if (res === "timeout") return;
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("devlink");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tar lane: a dangling symlink fails loudly (pre-gate it already threw ENOENT into code 2; gate keeps that)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-jstardangle-"));
    try {
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, "src", "a.txt"), "hello");
      symlinkSync("nowhere-target", path.join(dir, "src", "dangle"));
      const out = path.join(dir, "out.tar.gz");
      const res = await settleWithin(
        runJsArchive({ op: "compress", fmt: "tar.gz", outFile: out, names: ["src"], parent: dir }, {}),
        3000,
      );
      expect(res).not.toBe("timeout");
      if (res === "timeout") return;
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("dangle");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
