// --- runGio drain settle: a pipe-inheriting grandchild (gvfs helper shape)
// must not strand connect after gio is killed. runGio is a closure inside
// wireNetwork, so the test drives the exported connectServer seam with a
// fake gio shim on PATH; process.platform is flipped to linux for the window
// (isDarwin() reads it live, and wireNetwork captures it at construction) so
// the mount lambda takes the gio path even on a macOS host. ---
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { wireNetwork } from "./network";

const realPlatform = process.platform;
const waitFor = async (cond: () => boolean, ms = 2000): Promise<boolean> => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (cond()) return true;
    await Bun.sleep(10);
  }
  return cond();
};

describe("runGio grandchild pipe holder", () => {
  test.skipIf(!Bun.which("sh") || !Bun.which("sleep"))(
    "cancelled connect settles when a grandchild holds stdout open",
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-gio-"));
      const pidFile = path.join(dir, "grandchild.pid");
      const shimDir = path.join(dir, "bin");
      mkdirSync(shimDir, { recursive: true });
      // printf the credential prompt (no newline), then park a grandchild
      // on stdout and wait: SIGTERM/SIGKILL of the gio shim leaves the
      // grandchild holding the pipe, so only a reader cancel settles it
      writeFileSync(
        path.join(shimDir, "gio"),
        `#!/bin/sh\nprintf 'User: '\nsleep 30 &\necho $! > '${pidFile}'\nwait\n`,
      );
      chmodSync(path.join(shimDir, "gio"), 0o755);
      const oldPath = process.env.PATH;
      const oldRuntime = process.env.XDG_RUNTIME_DIR;
      const notices: string[] = [];
      let notifyDone: (() => void) | null = null;
      const notified = new Promise<void>((resolve) => {
        notifyDone = resolve;
      });
      Object.defineProperty(process, "platform", { value: "linux" });
      process.env.PATH = `${shimDir}${path.delimiter}${oldPath ?? ""}`;
      process.env.XDG_RUNTIME_DIR = path.join(dir, "runtime");
      const wiring = wireNetwork({
        getPrompt: () => ({
          // credential prompt answered with cancel: terminate() fires here.
          // Hold the answer until the shim's grandchild pidfile lands, so
          // terminate cannot SIGTERM the shim before it spawns the sleeper
          // (that ordering was a race: printf, prompt, SIGTERM all at once)
          open: async () => {
            await waitFor(() => existsSync(pidFile));
            return null;
          },
          close: () => {},
        }),
        notify: (msg) => {
          notices.push(msg);
          notifyDone?.();
        },
        nav: { renderAll: () => {}, navigate: () => {}, setStatusMsg: () => {} },
        home: dir,
        cwd: () => dir,
      });
      try {
        wiring.connectServer("sftp://user@example.com/pub");
        expect(await waitFor(() => existsSync(pidFile))).toBe(true);
        const settled = await Promise.race([
          notified.then(() => "settled" as const),
          Bun.sleep(3000).then(() => "timeout" as const),
        ]);
        expect(settled).toBe("settled");
        expect(notices.some((m) => m.startsWith("Connect failed:"))).toBe(true);
      } finally {
        // kill the grandchild sleep so no stray process outlives the test
        try {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
        } catch {}
        // let a (pre-fix) stranded connect finish settling on EOF before
        // restoring platform/PATH, so no late lambda reads the restored env
        await Promise.race([notified, Bun.sleep(1000)]);
        wiring.stop();
        Object.defineProperty(process, "platform", { value: realPlatform });
        if (oldPath === undefined) delete process.env.PATH;
        else process.env.PATH = oldPath;
        if (oldRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
        else process.env.XDG_RUNTIME_DIR = oldRuntime;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
