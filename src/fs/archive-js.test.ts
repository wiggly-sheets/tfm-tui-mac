import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
