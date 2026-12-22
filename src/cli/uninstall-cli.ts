// --- `tfm uninstall`: remove an install.sh install without touching user
// data unless --purge is given. Program files, the install marker, the update
// cache and the PATH entry are removed; settings, plugins, state and cache are
// kept. Refuses copies that install.sh did not install (same gate as --update). ---

import { lstatSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installRefusalReason } from "../app/update";
import { envOr } from "../lib/env";
import { errMessage } from "../lib/uiutil";
import { installDirOf, readInstallMarker, tfmDataDir } from "../fs/update-feed";

export type UninstallArgs = { cmd: "uninstall" | "help"; purge: boolean; error: null | string };

export const parseUninstallArgs = (args: string[]): UninstallArgs => {
  let purge = false;
  for (const a of args) {
    if (a === "help" || a === "--help" || a === "-h") return { cmd: "help", purge: false, error: null };
    if (a === "--purge" || a === "-p") {
      purge = true;
      continue;
    }
    return { cmd: "uninstall", purge, error: `unknown option '${a}' — try 'tfm uninstall help'` };
  }
  return { cmd: "uninstall", purge, error: null };
};

export const uninstallHelp = (): string => `tfm uninstall [--purge]

Remove an install.sh install: tfm, terminal-file-manager, tfm-ffmpeg, the
install marker and the PATH entry. Settings, plugins, state and cache are
kept unless --purge is given.

  -p, --purge   also remove configuration, plugins, state, cache and data
  -h, --help    show this help
`;

// The installer writes "\n# tfm PATH\n<one export/fish_add_path line>". Drop
// only that marker and the one line it introduces; everything else survives.
export const stripPathBlock = (src: string): { content: string; removed: boolean } => {
  const lines = src.split("\n");
  const out: string[] = [];
  let removed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "# tfm PATH") {
      removed = true;
      i++; // skip the line the marker introduces
      continue;
    }
    out.push(line);
  }
  return { content: out.join("\n"), removed };
};

export type UninstallCliDeps = {
  execPath?: string;
  marker?: unknown;
  home?: string;
  xdg?: { data?: string; config?: string; state?: string; cache?: string };
  out?: (line: string) => void;
  err?: (line: string) => void;
};

const xdgRoot = (env: string, home: string, fallback: string): string => envOr(env, path.join(home, fallback));

export const runUninstallCli = async (args: string[], deps: UninstallCliDeps = {}): Promise<number> => {
  const parsed = parseUninstallArgs(args);
  const out = deps.out ?? ((s) => console.log(s));
  const err = deps.err ?? ((s) => console.error(s));
  if (parsed.error) {
    err(`tfm: ${parsed.error}`);
    return 2;
  }
  if (parsed.cmd === "help") {
    out(uninstallHelp());
    return 0;
  }

  const home = deps.home ?? os.homedir();
  const configRoot = deps.xdg?.config ?? xdgRoot("XDG_CONFIG_HOME", home, ".config");
  const stateRoot = deps.xdg?.state ?? xdgRoot("XDG_STATE_HOME", home, path.join(".local", "state"));
  const cacheRoot = deps.xdg?.cache ?? xdgRoot("XDG_CACHE_HOME", home, ".cache");
  const dataDir = deps.xdg?.data ? path.join(deps.xdg.data, "tfm") : tfmDataDir();
  const configDir = path.join(configRoot, "tfm");
  const stateDir = path.join(stateRoot, "tfm");
  const cacheDir = path.join(cacheRoot, "tfm");

  const execPath = deps.execPath ?? process.execPath;
  const marker = deps.marker !== undefined ? deps.marker : readInstallMarker();
  const installDir = installDirOf(execPath);
  const refusal = installRefusalReason({ marker, execPath, installDirResolved: installDir });
  if (refusal) {
    err(`tfm: ${refusal}`);
    return 1;
  }

  const removed: string[] = [];
  const removeFile = async (p: string): Promise<void> => {
    try {
      const st = lstatSync(p);
      if (st.isDirectory()) return;
      await rm(p, { force: true });
      removed.push(p);
    } catch (e) {
      if ((e as { code?: string })?.code !== "ENOENT") throw e;
    }
  };

  try {
    await removeFile(path.join(installDir, "tfm"));
    await removeFile(path.join(installDir, "terminal-file-manager"));
    await removeFile(path.join(installDir, "tfm-ffmpeg"));
    await removeFile(path.join(dataDir, "install.json"));
    await removeFile(path.join(dataDir, "update-check.json"));

    // Drop our PATH block from the shell profiles the installer can edit.
    const rcFiles = [
      process.env.BASHRC || path.join(home, ".bashrc"),
      path.join(home, ".zshrc"),
      path.join(home, ".config", "fish", "config.fish"),
    ];
    for (const rc of [...new Set(rcFiles)]) {
      try {
        const src = readFileSync(rc, "utf8");
        const next = stripPathBlock(src);
        if (!next.removed) continue;
        writeFileSync(rc, next.content);
        removed.push(`PATH entry in ${rc}`);
      } catch (e) {
        if ((e as { code?: string })?.code !== "ENOENT") throw e;
      }
    }

    if (parsed.purge) {
      for (const dir of [dataDir, configDir, stateDir, cacheDir]) {
        await rm(dir, { recursive: true, force: true });
        removed.push(dir);
      }
    } else {
      // prune the data dir only when removing the marker/cache left it empty
      try {
        if (readdirSync(dataDir).length === 0) rmdirSync(dataDir);
      } catch {}
    }
  } catch (e) {
    err(`tfm: uninstall failed — ${errMessage(e)}`);
    return 1;
  }

  for (const r of removed) out(`removed ${r}`);
  out(
    parsed.purge
      ? "tfm uninstalled · configuration, plugins, state, cache and data removed"
      : "tfm uninstalled · settings, plugins, state, cache and data kept (use --purge to remove them)",
  );
  return 0;
};
