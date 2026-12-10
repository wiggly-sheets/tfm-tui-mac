// --- Executable launch policy: a +x file (or ELF/shebang content) runs
// instead of landing in the browser/editor via xdg-open. Detached spawn uses
// the file's own dir as cwd; terminal runs feed the absolute quoted path into
// the embedded pane. needsChmod files gain exec bits (where read exists)
// first, with a toast saying so. Extracted from wiring/grid so the grid
// wiring stays focused on renderers. ---

import path from "node:path";
import { statSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { spawnSafe } from "../fs/spawn-safe";
import { addExecBits, classifyPath, executableChoiceLabels, type ExecutableInfo } from "../fs/executable";
import { errMessage } from "../lib/uiutil";
import type { NotifyLevel } from "../lib/notify-level";

export type ExecLaunchDeps = {
  chrome: { notify: (m: string, t?: string, l?: NotifyLevel) => void };
  dlog: (m: string) => void;
  fileops: { terminal: { execInTerminal: (p: string) => void } };
  getPick: () => {
    open: (opts: { title: string; placeholder: string; items: { label: string; run: () => void }[] }) => void;
  };
};

export type ExecLaunch = {
  spawnDetached: (p: string) => void;
  ensureExec: (p: string) => Promise<boolean>;
  runExecutable: (p: string) => void;
  runExecutableInTerminal: (p: string) => void;
  askExecutable: (p: string, info: ExecutableInfo, openAnyway: () => void) => void;
};

export const makeExecLaunch = (deps: ExecLaunchDeps): ExecLaunch => {
  const { chrome, dlog, fileops, getPick } = deps;
  const spawnDetached = (p: string): void => {
    try {
      spawnSafe(p, [], { stdio: "ignore", detached: true, cwd: path.dirname(p) }, (err) => {
        dlog(`run ${p}: ${err.message}`);
        chrome.notify(`Can't run ${path.basename(p)} · ${err.message}`, "run", "error");
      }).unref?.();
    } catch (err) {
      chrome.notify(`Can't run ${path.basename(p)} · ${errMessage(err)}`, "run", "error");
      return;
    }
    chrome.notify(`Running ${path.basename(p)}`, "run", "info");
  };
  const ensureExec = async (p: string): Promise<boolean> => {
    try {
      await chmod(p, addExecBits(statSync(p).mode));
      return true;
    } catch (err) {
      chrome.notify(`Chmod failed (${errMessage(err)})`, "run", "error");
      return false;
    }
  };
  const runExecutable = (p: string): void => {
    const info = classifyPath(p);
    if (!info.executable) {
      chrome.notify(`Can't run ${path.basename(p)}`, "run", "error");
      return;
    }
    if (!info.needsChmod) {
      spawnDetached(p);
      return;
    }
    void (async () => {
      if (await ensureExec(p)) spawnDetached(p);
    })();
  };
  const runExecutableInTerminal = (p: string): void => {
    const info = classifyPath(p);
    if (!info.executable) {
      chrome.notify(`Can't run ${path.basename(p)}`, "run", "error");
      return;
    }
    if (!info.needsChmod) {
      fileops.terminal.execInTerminal(p);
      return;
    }
    void (async () => {
      if (await ensureExec(p)) fileops.terminal.execInTerminal(p);
    })();
  };
  const askExecutable = (p: string, info: ExecutableInfo, openAnyway: () => void): void => {
    const [runLabel, termLabel, openLabel] = executableChoiceLabels(info);
    getPick().open({
      title: `Run "${path.basename(p)}"?`,
      placeholder: "Choose how to open…",
      items: [
        { label: runLabel, run: () => runExecutable(p) },
        { label: termLabel, run: () => runExecutableInTerminal(p) },
        { label: openLabel, run: openAnyway },
      ],
    });
  };
  return { spawnDetached, ensureExec, runExecutable, runExecutableInTerminal, askExecutable };
};
