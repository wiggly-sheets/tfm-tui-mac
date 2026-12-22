import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseUninstallArgs, runUninstallCli, stripPathBlock, uninstallHelp } from "./uninstall-cli";

let root = "";
let home = "";
let binDir = "";
let dataHome = "";
let configHome = "";
let stateHome = "";
let cacheHome = "";
let marker: { version: string; installDir: string; repo: string; method: string };
let execPath = "";
const prevBashrc = process.env.BASHRC;

beforeEach(() => {
  delete process.env.BASHRC;
  root = mkdtempSync(path.join(os.tmpdir(), "tfm-uninstall-"));
  home = path.join(root, "home");
  binDir = path.join(root, "bin");
  dataHome = path.join(root, "data");
  configHome = path.join(root, "config");
  stateHome = path.join(root, "state");
  cacheHome = path.join(root, "cache");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const realBin = realpathSync(binDir);
  execPath = path.join(realBin, "tfm");
  marker = {
    version: "1.2.0",
    installDir: realBin,
    repo: "wiggly-sheets/tfm-tui-mac",
    method: "script",
  };
  writeFileSync(execPath, "binary");
  symlinkSync(path.join(realBin, "tfm"), path.join(realBin, "terminal-file-manager"));
  symlinkSync(path.join(realBin, "gone-ffmpeg"), path.join(realBin, "tfm-ffmpeg"));

  mkdirSync(path.join(dataHome, "tfm"), { recursive: true });
  writeFileSync(path.join(dataHome, "tfm", "install.json"), JSON.stringify(marker));
  writeFileSync(path.join(dataHome, "tfm", "update-check.json"), "{}");
  writeFileSync(path.join(home, ".zshrc"), 'export EDITOR=vim\n\n# tfm PATH\nexport PATH="/x:$PATH"\nexport FOO=bar\n');
});

afterEach(() => {
  if (prevBashrc === undefined) delete process.env.BASHRC;
  else process.env.BASHRC = prevBashrc;
  rmSync(root, { recursive: true, force: true });
});

const deps = () => ({
  execPath,
  marker,
  home,
  xdg: { data: dataHome, config: configHome, state: stateHome, cache: cacheHome },
});
const outSetup = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, d: { ...deps(), out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
};

describe("parseUninstallArgs", () => {
  test("bare uninstall keeps user data; --purge opts in", () => {
    expect(parseUninstallArgs([])).toEqual({ cmd: "uninstall", purge: false, error: null });
    expect(parseUninstallArgs(["--purge"]).purge).toBe(true);
    expect(parseUninstallArgs(["-p"]).purge).toBe(true);
    expect(parseUninstallArgs(["help"]).cmd).toBe("help");
    expect(parseUninstallArgs(["--nope"]).error).toMatch(/unknown/);
  });
});

describe("stripPathBlock", () => {
  test("drops the marker and the one line it introduces", () => {
    const { content, removed } = stripPathBlock(
      'export EDITOR=vim\n\n# tfm PATH\nexport PATH="/x:$PATH"\nexport FOO=bar\n',
    );
    expect(removed).toBe(true);
    expect(content).toContain("export EDITOR=vim");
    expect(content).toContain("export FOO=bar");
    expect(content).not.toContain("# tfm PATH");
  });
  test("a file without the marker is untouched", () => {
    expect(stripPathBlock("export EDITOR=vim\n").removed).toBe(false);
  });
});

describe("runUninstallCli", () => {
  test("default removes program files, marker, cache and PATH entry; keeps user data", async () => {
    mkdirSync(path.join(configHome, "tfm"), { recursive: true });
    writeFileSync(path.join(configHome, "tfm", "config.toml"), "[ui]\n");
    mkdirSync(path.join(stateHome, "tfm"), { recursive: true });
    writeFileSync(path.join(stateHome, "tfm", "session.json"), "{}");
    mkdirSync(path.join(cacheHome, "tfm"), { recursive: true });
    writeFileSync(path.join(cacheHome, "tfm", "cache"), "x");
    const { out, err, d } = outSetup();
    expect(await runUninstallCli([], d)).toBe(0);
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain("tfm uninstalled");
    expect(existsSync(execPath)).toBe(false);
    expect(existsSync(path.join(path.dirname(execPath), "terminal-file-manager"))).toBe(false);
    expect(() => lstatSync(path.join(path.dirname(execPath), "tfm-ffmpeg"))).toThrow();
    expect(existsSync(path.join(dataHome, "tfm", "install.json"))).toBe(false);
    expect(existsSync(path.join(dataHome, "tfm", "update-check.json"))).toBe(false);
    expect(existsSync(path.join(dataHome, "tfm"))).toBe(false); // empty data dir pruned
    const rc = readFileSync(path.join(home, ".zshrc"), "utf8");
    expect(rc).not.toContain("# tfm PATH");
    expect(rc).toContain("export EDITOR=vim");
    expect(rc).toContain("export FOO=bar");
    expect(existsSync(path.join(configHome, "tfm", "config.toml"))).toBe(true);
    expect(existsSync(path.join(stateHome, "tfm", "session.json"))).toBe(true);
    expect(existsSync(path.join(cacheHome, "tfm", "cache"))).toBe(true);
  });

  test("--purge also removes configuration, state, cache and data checkout", async () => {
    mkdirSync(path.join(dataHome, "tfm", "src"), { recursive: true });
    writeFileSync(path.join(dataHome, "tfm", "src", "file"), "x");
    mkdirSync(path.join(configHome, "tfm"), { recursive: true });
    writeFileSync(path.join(configHome, "tfm", "config.toml"), "[ui]\n");
    mkdirSync(path.join(stateHome, "tfm"), { recursive: true });
    writeFileSync(path.join(stateHome, "tfm", "session.json"), "{}");
    mkdirSync(path.join(cacheHome, "tfm"), { recursive: true });
    writeFileSync(path.join(cacheHome, "tfm", "cache"), "x");
    const { out, d } = outSetup();
    expect(await runUninstallCli(["--purge"], d)).toBe(0);
    expect(out.join("\n")).toContain("data removed");
    expect(existsSync(path.join(dataHome, "tfm"))).toBe(false);
    expect(existsSync(path.join(configHome, "tfm"))).toBe(false);
    expect(existsSync(path.join(stateHome, "tfm"))).toBe(false);
    expect(existsSync(path.join(cacheHome, "tfm"))).toBe(false);
  });

  test("refuses a dev run or mismatched install marker", async () => {
    const { err, d } = outSetup();
    const code = await runUninstallCli([], { ...d, execPath: "/usr/local/bin/bun" });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("compiled");
    expect(existsSync(execPath)).toBe(true);
  });

  test("help exits 0 and prints usage", async () => {
    const out: string[] = [];
    expect(await runUninstallCli(["help"], { out: (l) => out.push(l) })).toBe(0);
    expect(out.join("\n")).toBe(uninstallHelp());
  });
});
