// Headless self-update: the ffmpeg sidecar gate must count a dangling
// tfm-ffmpeg symlink as an existing sidecar (pathOccupied/lstat), not as
// absent (existsSync follows links). Fetch is faked from memory with
// gzipped shell-script payloads; the install marker lives under an
// isolated XDG_DATA_HOME — no network, no real install dir.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { gzipSync } from "fflate";
import pkg from "../../package.json";
import { REPO } from "../app/update";
import { runUpdateCli } from "./update-cli";

const shaOf = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

let tmp: string;
const prevData = process.env.XDG_DATA_HOME;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "tfm-update-cli-"));
  process.env.XDG_DATA_HOME = path.join(tmp, "data");
});
afterEach(() => {
  if (prevData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = prevData;
  rmSync(tmp, { recursive: true, force: true });
});

describe("runUpdateCli ffmpeg sidecar gate", () => {
  test("a dangling tfm-ffmpeg symlink counts as an existing sidecar and is refreshed", async () => {
    const installDir = path.join(tmp, "install");
    mkdirSync(installDir, { recursive: true });
    const stageDir = path.join(tmp, "stage");
    mkdirSync(stageDir, { recursive: true });
    const execPath = path.join(installDir, "tfm");
    writeFileSync(execPath, "old tfm\n");
    // installDirOf resolves the exec path, so the marker must carry the real path
    const markerDir = path.join(tmp, "data", "tfm");
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(
      path.join(markerDir, "install.json"),
      JSON.stringify({
        version: pkg.version,
        installDir: realpathSync(installDir),
        repo: REPO,
        method: "script",
      }),
    );
    const ffDest = path.join(installDir, "tfm-ffmpeg");
    symlinkSync(path.join(installDir, "no-such-ffmpeg"), ffDest);
    // precondition: existsSync follows the link and reads the slot as absent
    expect(existsSync(ffDest)).toBe(false);
    expect(lstatSync(ffDest).isSymbolicLink()).toBe(true);

    const next = `${Number(pkg.version.split(".")[0]) + 1}.0.0`;
    const tag = `v${next}`;
    const tfmAsset = "tfm-aarch64-macos.gz";
    const ffAsset = "tfm-ffmpeg-aarch64-macos.gz";
    const payloads = new Map<string, Uint8Array>([
      [tfmAsset, gzipSync(Buffer.from(`#!/bin/sh\necho tfm ${next}\n`))],
      [ffAsset, gzipSync(Buffer.from("#!/bin/sh\necho ffmpeg version fake\n"))],
    ]);
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        return new Response(
          JSON.stringify({
            tag_name: tag,
            assets: [{ name: tfmAsset }, { name: ffAsset }],
          }),
        );
      }
      const asset = [...payloads.keys()].find((k) => url.endsWith(k) || url.endsWith(`${k}.sha256`));
      if (!asset) return new Response("not found", { status: 404 });
      const gz = payloads.get(asset)!;
      if (url.endsWith(".sha256")) return new Response(`${shaOf(gz)}  ${asset}\n`);
      return new Response(gz);
    }) as unknown as typeof fetch;

    const outLines: string[] = [];
    const errLines: string[] = [];
    const code = await runUpdateCli({
      execPath,
      platform: "darwin",
      arch: "arm64",
      tmpDir: stageDir,
      fetchImpl: fakeFetch,
      out: (l) => outLines.push(l),
      err: (l) => errLines.push(l),
    });
    expect(code).toBe(0);
    expect(errLines.filter((l) => l.includes("ffmpeg"))).toEqual([]);
    expect(outLines).toContain("updated the tfm-ffmpeg sidecar");
    // rename replaced the dangling link itself with the refreshed sidecar
    expect(lstatSync(ffDest).isSymbolicLink()).toBe(false);
    expect(lstatSync(ffDest).isFile()).toBe(true);
    expect(readFileSync(ffDest, "utf8")).toContain("fake");
  });
});
