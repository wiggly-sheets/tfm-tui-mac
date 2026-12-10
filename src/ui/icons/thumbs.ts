import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { atomicWriteFile } from "../../fs/fsutil";
import { isDarwin } from "../../fs/darwin";
import { resetVideoBin, videoBin } from "../../fs/videobin";
import { errMessage } from "../../lib/uiutil";
import { swallow } from "../../app/log";
import { lruGet, lruSet, failedThumbs, FAILED_THUMBS_MAX, thumbCache } from "./raster-cache";
import { renderRasterPng, renderQlmanagePng, hasQlmanage, pngFromProc, rasterLaneFor } from "./decoders";
import { renderVectorPng } from "./svg-raster";
import { svgRenderer } from "./registry";

const THUMB_DISK_VER = "v4";
const THUMB_CACHE_MAX = 200;
const home = os.homedir();

const thumbDiskDir = (): string => path.join(process.env.XDG_CACHE_HOME ?? path.join(home, ".cache"), "tfm", "thumbs");
const thumbDiskPath = (key: string): string =>
  path.join(thumbDiskDir(), `${createHash("sha1").update(`${THUMB_DISK_VER}:${key}`).digest("hex").slice(0, 20)}.png`);

const ensureThumbDir = async (): Promise<void> => {
  try {
    await mkdir(thumbDiskDir(), { recursive: true });
  } catch (err) {
    swallow("thumb disk cache dir", err);
  }
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const canThumbVideo = (): boolean => videoBin() !== null || (isDarwin() && hasQlmanage());
export const videoThumbFilter = (pxW: number, pxH: number): string =>
  `scale=${pxW}:${pxH}:force_original_aspect_ratio=decrease`;

const renderVideoPng = async (p: string, pxW: number, pxH: number): Promise<Uint8Array> => {
  const vb = videoBin();
  if (!vb) {
    if (isDarwin() && hasQlmanage()) return renderQlmanagePng(p, pxW, pxH);
    throw new Error(`no video ffmpeg available: ${p}`);
  }
  const vf = videoThumbFilter(pxW, pxH);
  const attempt = (ss: string) =>
    pngFromProc(
      spawn(vb.bin, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        ss,
        "-i",
        p,
        "-frames:v",
        "1",
        "-vf",
        vf,
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "-",
      ]),
      "ffmpeg",
    );
  try {
    return await attempt("1");
  } catch (err) {
    if (errMessage(err).includes("timed out")) throw err;
    try {
      return await attempt("0");
    } catch (err2) {
      const msg = errMessage(err2);
      if (!msg.includes("timed out") && !/exited \d+/.test(msg)) resetVideoBin();
      throw err2;
    }
  }
};

export const THUMB_COOL_MS = 3000;
export const thumbCooloffMs = (mtimeMs: number, now: number): number => {
  if (mtimeMs <= 0) return 0;
  const wait = THUMB_COOL_MS - (now - mtimeMs);
  return wait > 0 ? Math.min(wait, THUMB_COOL_MS) : 0;
};

export const thumbCacheKey = (
  path: string,
  mtimeMs: number,
  size: number,
  pxW: number,
  pxH: number,
  bg: string,
  mode: string,
): string =>
  mode.startsWith("vec:")
    ? `${path}|${mtimeMs}|${size}|${pxW}x${pxH}|${bg}|${mode}`
    : `${path}|${mtimeMs}|${size}|${pxW}x${pxH}|${mode}`;

export const thumbPng = (
  path: string,
  mtimeMs: number,
  size: number,
  pxW: number,
  pxH: number,
  bg: string,
  vector = false,
  video = false,
): Promise<Uint8Array> => {
  const lane = rasterLaneFor(path);
  const vb = video ? videoBin() : null;
  const mode = video
    ? `video:${vb?.source ?? "none"}`
    : vector
      ? `vec:${svgRenderer() ?? "none"}`
      : lane
        ? `raster:${lane}`
        : "raster";
  const key = thumbCacheKey(path, mtimeMs, size, pxW, pxH, bg, mode);
  if (failedThumbs.has(key)) return Promise.reject(new Error(`thumb previously failed: ${path}`));
  let p = lruGet(thumbCache, key);
  if (!p) {
    p = (async () => {
      try {
        const cached = readFileSync(thumbDiskPath(key));
        return new Uint8Array(cached);
      } catch {}
      const wait = thumbCooloffMs(mtimeMs, Date.now());
      if (wait > 0) await sleep(wait);
      const bytes = await (video
        ? renderVideoPng(path, pxW, pxH)
        : vector
          ? renderVectorPng(path, pxW, pxH, bg)
          : renderRasterPng(path, pxW, pxH, bg));
      const diskPath = thumbDiskPath(key);
      void ensureThumbDir().then(() =>
        atomicWriteFile(diskPath, bytes).catch((err) => swallow("thumb disk cache write", err)),
      );
      return bytes;
    })();
    p.catch(() => {
      thumbCache.delete(key);
      if (failedThumbs.size >= FAILED_THUMBS_MAX) failedThumbs.clear();
      failedThumbs.add(key);
    });
    lruSet(thumbCache, key, p, THUMB_CACHE_MAX);
  }
  return p;
};
