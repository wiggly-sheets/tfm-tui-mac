// --- Self-update side effects: checks GitHub for the latest release, then
// downloads the current platform's binary, verifies its checksum, smoke-tests
// it and swaps it in atomically. Shared by `tfm --update` and the in-app
// About row; all IO seams are injectable so tests never touch the network. ---

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pkg from "../../package.json";
import { pathOccupied } from "../fs/fsutil";
import { errMessage } from "../lib/uiutil";
import {
  fetchLatestRelease,
  downloadVerifiedBinary,
  installDirOf,
  readInstallMarker,
  refreshSecondName,
  replaceBinaryAtomic,
  smokeRun,
  writeUpdateCheck,
} from "../fs/update-feed";
import {
  installRefusalReason,
  isNewer,
  REPO,
  releaseBaseUrl,
  UPDATE_REFUSALS,
  updateAssetName,
  versionOf,
} from "./update";

export type UpdateCliDeps = {
  execPath?: string;
  platform?: string;
  arch?: string;
  tmpDir?: string;
  fetchImpl?: typeof fetch;
  out?: (line: string) => void;
  err?: (line: string) => void;
};

export type SelfUpdateOutcome =
  | { kind: "refused"; reason: string }
  | { kind: "unreachable" }
  | { kind: "current"; current: string }
  | {
      kind: "updated";
      from: string;
      to: string;
      tag: string;
      sidecarUpdated: boolean;
      warnings: string[];
    }
  | { kind: "failed"; message: string };

export type SelfUpdateResult = { code: number; outcome: SelfUpdateOutcome };

export const runSelfUpdate = async (deps: UpdateCliDeps = {}): Promise<SelfUpdateResult> => {
  const out = deps.out ?? ((s) => console.log(s));
  const err = deps.err ?? ((s) => console.error(s));
  const execPath = deps.execPath ?? process.execPath;
  const marker = readInstallMarker();
  const installDir = installDirOf(execPath);
  const refusal = installRefusalReason({ marker, execPath, installDirResolved: installDir });
  if (refusal) {
    err(`tfm: ${refusal}`);
    return { code: 1, outcome: { kind: "refused", reason: refusal } };
  }
  const arch = updateAssetName(deps.platform ?? process.platform, deps.arch ?? process.arch);
  if (!arch) {
    err(`tfm: ${UPDATE_REFUSALS.arch}`);
    return { code: 1, outcome: { kind: "failed", message: UPDATE_REFUSALS.arch } };
  }
  const fetchDeps = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {};
  const tmp = deps.tmpDir ?? (await mkdtemp(path.join(os.tmpdir(), "tfm-update-")));
  const ownsTmp = deps.tmpDir === undefined;
  try {
    out(`checking ${REPO} for a newer release`);
    const release = await fetchLatestRelease(fetchDeps);
    if (!release) {
      err("tfm: could not reach GitHub — check your connection and try again");
      return { code: 1, outcome: { kind: "unreachable" } };
    }
    if (!isNewer(release.tag, pkg.version)) {
      out(`tfm ${pkg.version} is already up to date`);
      return { code: 0, outcome: { kind: "current", current: pkg.version } };
    }
    const next = versionOf(release.tag);
    const base = releaseBaseUrl(release.tag);
    const destBin = path.join(installDir, "tfm");
    out(`downloading tfm ${next} (${arch})`);
    let staged: string;
    try {
      staged = await downloadVerifiedBinary({ base, asset: `tfm-${arch}.gz`, dir: tmp, ...fetchDeps });
    } catch (e) {
      err(`tfm: download failed — ${errMessage(e)}`);
      return { code: 1, outcome: { kind: "failed", message: `download failed — ${errMessage(e)}` } };
    }
    const smoke = await smokeRun(staged, ["--version"]);
    if (smoke.code !== 0 || !smoke.stdout.includes(`tfm ${next}`)) {
      err(`tfm: the downloaded build did not report tfm ${next} — nothing was changed`);
      return {
        code: 1,
        outcome: { kind: "failed", message: `the downloaded build did not report tfm ${next}` },
      };
    }
    try {
      await replaceBinaryAtomic(staged, destBin);
    } catch (e) {
      err(`tfm: could not replace ${destBin} — ${errMessage(e)}`);
      return { code: 1, outcome: { kind: "failed", message: `could not replace ${destBin} — ${errMessage(e)}` } };
    }
    await refreshSecondName(installDir);
    // ffmpeg sidecar is best-effort: only when this install already has one and
    // the release ships it, and a failure must not fail the main update.
    const ffAsset = `tfm-ffmpeg-${arch}.gz`;
    const ffDest = path.join(installDir, "tfm-ffmpeg");
    const warnings: string[] = [];
    let sidecarUpdated = false;
    // pathOccupied (lstat), not existsSync: a dangling tfm-ffmpeg link still
    // means this install has a sidecar slot to refresh
    if (pathOccupied(ffDest) && release.assets.includes(ffAsset)) {
      try {
        const ff = await downloadVerifiedBinary({ base, asset: ffAsset, dir: tmp, ...fetchDeps });
        const ffSmoke = await smokeRun(ff, ["-hide_banner", "-version"]);
        if (ffSmoke.code !== 0) throw new Error("the ffmpeg build did not run");
        await replaceBinaryAtomic(ff, ffDest);
        sidecarUpdated = true;
        out("updated the tfm-ffmpeg sidecar");
      } catch (e) {
        const warning = `ffmpeg sidecar not updated — ${errMessage(e)}`;
        warnings.push(warning);
        err(`tfm: warning: ${warning}`);
      }
    }
    // record the installed tag so the next launch does not toast what we just
    // installed
    await writeUpdateCheck({ at: Date.now(), tag: release.tag, notifiedTag: release.tag }).catch(() => {});
    out(`updated tfm ${pkg.version} → ${next} · restart tfm to use it`);
    return {
      code: 0,
      outcome: { kind: "updated", from: pkg.version, to: next, tag: release.tag, sidecarUpdated, warnings },
    };
  } finally {
    if (ownsTmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
};
