import { execFile } from "node:child_process";
import { lstatSync, type Stats } from "node:fs";
import { promisify } from "node:util";
import { isDarwin, parseMdlsTags, syncStarTag } from "./darwin";
import { readStarredList, starredRegistryAdd, starredRegistryRemove } from "./recent";

// lstat that never throws — a just-deleted source reports null instead of
// aborting the Properties dialog.
export const lstatPath = (p: string): Stats | null => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};

export type StarExec = (bin: string, args: string[], opts?: { timeout?: number }) => Promise<{ stdout?: unknown }>;

const execFileP = promisify(execFile);

// Default exec adapter: the leaf owns the process plumbing, so the widgets
// only pass it through and stay rendering code.
export const starExec: StarExec = (bin, args, opts) => execFileP(bin, args, opts ?? { timeout: 10_000 });

// Linux (gio) star write.
export const writeGioStarred = (exec: StarExec, targetPath: string, starred: boolean): void => {
  void exec("gio", ["set", "-t", "string", targetPath, "metadata::starred", starred ? "true" : ""], {
    timeout: 10_000,
  }).catch(() => {});
};

// Linux (gio) star read → whether the path is starred.
export const readGioStarred = async (exec: StarExec, targetPath: string): Promise<boolean> => {
  try {
    const { stdout } = await exec("gio", ["info", "-a", "metadata::starred", targetPath], { timeout: 10_000 });
    const m = String(stdout ?? "").match(/metadata::starred:\s*(\S+)/);
    return !!m && m[1] !== "";
  } catch {
    return false;
  }
};

// macOS (mdls) star read → whether "Starred" is among the user tags.
export const readMdlsStarred = async (exec: StarExec, targetPath: string): Promise<boolean> => {
  try {
    const { stdout } = await exec("mdls", ["-raw", "-name", "kMDItemUserTags", targetPath], { timeout: 10_000 });
    return parseMdlsTags(String(stdout ?? "")).includes("Starred");
  } catch {
    return false;
  }
};

export type StarDeps = {
  exec: StarExec;
  which?: (bin: string) => string | null;
  platform?: string;
};

// Registry read: whether tfm's own starred list contains the path.
export const isPathStarred = (targetPath: string): boolean => readStarredList().includes(targetPath);

// Star toggle write sequence (registry first, then the platform surface):
// Finder tags via the `tag` CLI only on macOS (syncStarTag no-ops without
// it, leaving the registry as the source of truth); gio metadata on Linux.
export const setStarred = (deps: StarDeps, targetPath: string, starred: boolean): void => {
  if (starred) starredRegistryAdd(targetPath);
  else starredRegistryRemove(targetPath);
  if (isDarwin(deps.platform)) {
    syncStarTag(
      {
        which: deps.which ?? ((bin) => Bun.which(bin)),
        exec: (bin, args) => deps.exec(bin, args, { timeout: 10_000 }).catch(() => {}),
      },
      starred,
      targetPath,
    );
    return;
  }
  writeGioStarred(deps.exec, targetPath, starred);
};

// Adopt-on-read: a star made outside tfm (Finder tag / gio metadata) joins
// the registry. `currentStarred` is read at RESOLVE time (not call time):
// the platform read snapshots state at spawn, so a toggle landing while the
// read is in flight must not be clobbered by the captured value. Returns
// the resulting starred state; never throws (the platform reads already
// degrade to false on any failure).
export const adoptExternalStar = async (
  deps: StarDeps,
  targetPath: string,
  currentStarred: () => boolean,
): Promise<boolean> => {
  const found = isDarwin(deps.platform)
    ? await readMdlsStarred(deps.exec, targetPath)
    : await readGioStarred(deps.exec, targetPath);
  if (found && !currentStarred()) {
    starredRegistryAdd(targetPath);
    return true;
  }
  return currentStarred();
};
