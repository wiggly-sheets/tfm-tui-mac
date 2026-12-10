import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import os from "node:os";
import { atomicWriteFile } from "../../fs/fsutil";
import { swallow } from "../../app/log";
import type { IconStyle } from "../../config/config-schema";
import { iconCacheKey, renderInproc, resolveIconName, svgRenderer, svgSourceMtime } from "./registry";
import { embeddedIconTexts, svgAssetPath } from "./registry";
import { rasterizeSvg, renderInprocExact } from "./svg-raster";
import { glyphFor } from "../glyphs";

// --- bounded LRU ------------------------------------------------------------

export const lruGet = <V>(m: Map<string, V>, k: string): V | undefined => {
  const v = m.get(k);
  if (v !== undefined) {
    m.delete(k);
    m.set(k, v);
  }
  return v;
};
export const lruSet = <V>(m: Map<string, V>, k: string, v: V, cap: number): void => {
  m.delete(k);
  m.set(k, v);
  while (m.size > cap) {
    const oldest = m.keys().next().value;
    if (oldest === undefined) break;
    m.delete(oldest);
  }
};

const ICON_CACHE_MAX = 400;
const BRAND_CACHE_MAX = 8;
const GLYPH_CACHE_MAX = 200;

// --- icon cache --------------------------------------------------------------

const iconCache = new Map<string, Uint8Array>();
const inflightIcons = new Map<string, Promise<Uint8Array>>();

// --- brand cache -------------------------------------------------------------

const brandCache = new Map<string, Uint8Array>();
const inflightBrand = new Map<string, Promise<Uint8Array>>();

// --- glyph cache -------------------------------------------------------------

const glyphCache = new Map<string, Uint8Array>();
const inflightGlyphs = new Map<string, Promise<Uint8Array>>();

const glyphSvgTemplate = (ch: string, fg: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><text x="12" y="16" font-size="24" text-anchor="middle" dominant-baseline="central" fill="${fg}">${ch}</text></svg>`;

const glyphCacheKey = (name: string, fg: string, bg: string, pxW: number, pxH: number, transparent = false): string =>
  transparent ? `glyph:${name}:${fg}:${pxW}x${pxH}|t` : `glyph:${name}:${fg}:${bg}:${pxW}x${pxH}`;

export const clearGlyphCaches = (): void => {
  glyphCache.clear();
  inflightGlyphs.clear();
};

// --- disk cache for icons ----------------------------------------------------

const ICON_DISK_VER = "v5";
const home = os.homedir();
const iconSalt = (): string => `${ICON_DISK_VER}:${svgRenderer() ?? "none"}`;
const iconDiskDir = (): string => path.join(process.env.XDG_CACHE_HOME ?? path.join(home, ".cache"), "tfm", "icons");
const iconDiskPath = (key: string): string =>
  path.join(iconDiskDir(), `${createHash("sha1").update(`${iconSalt()}:${key}`).digest("hex").slice(0, 20)}.png`);
let iconDirReady: Promise<void> | null = null;
const ensureIconDir = (): Promise<void> =>
  (iconDirReady ??= mkdir(iconDiskDir(), { recursive: true })
    .then(() => undefined)
    .catch(() => {}));

// --- raster concurrency ------------------------------------------------------

const RASTER_CONCURRENCY = 12;
let rasterActive = 0;
const rasterWaiters: (() => void)[] = [];
export const acquireRasterSlot = async (): Promise<void> => {
  if (rasterActive >= RASTER_CONCURRENCY) await new Promise<void>((r) => rasterWaiters.push(r));
  rasterActive++;
};
export const releaseRasterSlot = () => {
  rasterActive--;
  rasterWaiters.shift()?.();
};

// --- thumb cache (memory + failed set) --------------------------------------

export const thumbCache = new Map<string, Promise<Uint8Array>>();
export const failedThumbs = new Set<string>();
export const FAILED_THUMBS_MAX = 4096;

// --- iconPng ----------------------------------------------------------------

export const iconPng = async (
  name: string,
  fg: string,
  bg: string,
  pxW: number,
  pxH: number,
  opts?: { transparent?: boolean; style?: IconStyle },
): Promise<Uint8Array> => {
  const transparent = opts?.transparent ?? false;
  const asset = resolveIconName(name, opts?.style ?? "filled");
  const key = iconCacheKey(asset, fg, bg, pxW, pxH, svgSourceMtime(asset), transparent);
  const hit = lruGet(iconCache, key);
  if (hit) return hit;
  const running = inflightIcons.get(key);
  if (running) return running;
  try {
    const cached = readFileSync(iconDiskPath(key));
    const bytes = new Uint8Array(cached);
    lruSet(iconCache, key, bytes, ICON_CACHE_MAX);
    return bytes;
  } catch {}
  const job = (async () => {
    await acquireRasterSlot();
    try {
      const bytes = await rasterizeSvg(asset, fg, bg, pxW, pxH, transparent);
      lruSet(iconCache, key, bytes, ICON_CACHE_MAX);
      const diskPath = iconDiskPath(key);
      void ensureIconDir().then(() =>
        atomicWriteFile(diskPath, bytes).catch((err) => swallow("icon disk cache write", err)),
      );
      return bytes;
    } finally {
      releaseRasterSlot();
    }
  })();
  inflightIcons.set(key, job);
  job.finally(() => inflightIcons.delete(key)).catch(() => {});
  return job;
};

// --- brandPng ---------------------------------------------------------------

export const brandPng = async (name: string, pxW: number, pxH: number, bg?: string): Promise<Uint8Array> => {
  const key = `brand:${name}:${pxW}x${pxH}|src${svgSourceMtime(name)}${bg === undefined ? "|t" : `|${bg}`}`;
  const hit = lruGet(brandCache, key);
  if (hit) return hit;
  const running = inflightBrand.get(key);
  if (running) return running;
  try {
    const cached = readFileSync(iconDiskPath(key));
    const bytes = new Uint8Array(cached);
    lruSet(brandCache, key, bytes, BRAND_CACHE_MAX);
    return bytes;
  } catch {}
  const job = (async () => {
    await acquireRasterSlot();
    try {
      if (!svgRenderer()) throw new Error("no SVG rasterizer available (bun add @resvg/resvg-js)");
      const svg = (await embeddedIconTexts()).get(name) ?? readFileSync(svgAssetPath(name), "utf8");
      const bytes = renderInprocExact(svg, pxW, pxH, bg);
      lruSet(brandCache, key, bytes, BRAND_CACHE_MAX);
      const diskPath = iconDiskPath(key);
      void ensureIconDir().then(() =>
        atomicWriteFile(diskPath, bytes).catch((err) => swallow("brand disk cache write", err)),
      );
      return bytes;
    } finally {
      releaseRasterSlot();
    }
  })();
  inflightBrand.set(key, job);
  job.finally(() => inflightBrand.delete(key)).catch(() => {});
  return job;
};

// need embeddedIconTexts, svgAssetPath from registry
// --- glyphPng ---------------------------------------------------------------

export const glyphPng = async (
  name: string,
  fg: string,
  bg: string,
  pxW: number,
  pxH: number,
  opts?: { transparent?: boolean; style?: IconStyle },
): Promise<Uint8Array> => {
  const transparent = opts?.transparent ?? false;
  const ch = glyphFor(name, opts?.style ?? "filled");
  if (ch === "\u{FFFD}") throw new Error(`no glyph for ${name}`);
  const key = glyphCacheKey(name, fg, bg, pxW, pxH, transparent);
  const hit = lruGet(glyphCache, key);
  if (hit) return hit;
  const running = inflightGlyphs.get(key);
  if (running) return running;
  const job = (async () => {
    await acquireRasterSlot();
    try {
      if (!svgRenderer()) throw new Error("no SVG rasterizer available (bun add @resvg/resvg-js)");
      const svg = glyphSvgTemplate(ch, fg);
      const bytes = renderInproc(svg, pxW, pxH, transparent ? undefined : bg);
      lruSet(glyphCache, key, bytes, GLYPH_CACHE_MAX);
      const diskPath = iconDiskPath(key);
      void ensureIconDir().then(() =>
        atomicWriteFile(diskPath, bytes).catch((err) => swallow("glyph disk cache write", err)),
      );
      return bytes;
    } finally {
      releaseRasterSlot();
    }
  })();
  inflightGlyphs.set(key, job);
  job.finally(() => inflightGlyphs.delete(key)).catch(() => {});
  return job;
};

// --- clear caches ------------------------------------------------------------

export const clearIconCaches = (): void => {
  iconCache.clear();
  brandCache.clear();
  glyphCache.clear();
  thumbCache.clear();
  failedThumbs.clear();
};

export const clearFailedThumbs = (): void => {
  failedThumbs.clear();
};
