import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IconStyle } from "../../config/config-schema";
import { swallow } from "../../app/log";

// thumbnail raster cap: files over this keep their icon (thumbPlanFor).
// Exported so ui-grid-rows' plan and ui-slots' probe share one predicate.
// (lives here as a leaf constant; thumbs re-exports it at the barrel)
export const THUMB_MAX_BYTES = 26214400;

// --- disk cache plumbing (icons + thumbs) -----------------------------------
// Shared tfm/<name> cache root + salted sha1 path. Salt/version stays with
// each caller (icons include the renderer, thumbs do not); the mkdir ensure
// also stays per-module (memoized vs logged-per-call).
export const diskCacheDir = (name: string): string =>
  path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "tfm", name);
export const diskCachePath = (name: string, salt: string, key: string): string =>
  path.join(diskCacheDir(name), `${createHash("sha1").update(`${salt}:${key}`).digest("hex").slice(0, 20)}.png`);

// --- embedded icon set ------------------------------------------------------

type EmbeddedFile = { name?: unknown; text: () => Promise<string> };

export const loadEmbeddedIcons = (files: readonly EmbeddedFile[]): Promise<Map<string, string>> =>
  (async () => {
    const map = new Map<string, string>();
    for (const f of files) {
      try {
        const raw = typeof f === "object" && f !== null && "name" in f ? f.name : undefined;
        const iconName = typeof raw === "string" ? raw.match(/^(.+)-[a-z0-9]{8}\.svg$/i)?.[1] : undefined;
        if (iconName) map.set(iconName, await f.text());
      } catch (err) {
        swallow("embedded icon blob unreadable", err);
      }
    }
    return map;
  })();

let embeddedIconsP: Promise<Map<string, string>> | null = null;
export const embeddedIconTexts = (): Promise<Map<string, string>> =>
  (embeddedIconsP ??= loadEmbeddedIcons(Bun.embeddedFiles ?? []));

export const warmEmbeddedIcons = (): void => {
  void embeddedIconTexts();
};

export const svgAssetPath = (name: string): string => `${import.meta.dir}/../../../assets/icons/${name}.svg`;

export const loadSvgText = async (name: string): Promise<string> =>
  (await embeddedIconTexts()).get(name) ?? readFileSync(svgAssetPath(name), "utf8");

// --- outline icon table -----------------------------------------------------

export const OUTLINE_ICONS: ReadonlySet<string> = new Set([
  "home",
  "star",
  "clock",
  "bookmark",
  "trash-can",
  "folder",
  "eject",
  "file",
  "cog",
  "power-plug",
  "eye",
  "eye-off",
  "pencil",
  "checkbox-marked",
  "play",
  "plus",
  "folder-plus",
  "keyboard",
  "palette",
  "lightning-bolt",
  "information",
  "help",
  "checkbox-blank",
  "book-open",
  "database",
  "certificate",
  "cube",
  "email",
  "file-code",
  "file-document",
  "file-image",
  "file-video",
  "file-music",
  "zip-box",
]);

export const resolveIconName = (name: string, style: IconStyle = "filled"): string =>
  style === "outline" && OUTLINE_ICONS.has(name) ? `${name}-outline` : name;

// --- SVG source mtime ------------------------------------------------------

const svgMtimeCache = new Map<string, number>();
export const svgSourceMtime = (name: string): number => {
  let v = svgMtimeCache.get(name);
  if (v === undefined) {
    try {
      v = statSync(svgAssetPath(name)).mtimeMs;
    } catch {
      v = 0;
    }
    svgMtimeCache.set(name, v);
  }
  return v;
};

// --- SVG aspect -----------------------------------------------------------

export const svgAspect = async (name: string): Promise<number | null> => {
  let svg: string;
  try {
    svg = await loadSvgText(name);
  } catch {
    return null;
  }
  const tag = svg.slice(0, svg.indexOf(">") + 1);
  const num = (re: RegExp): number | null => {
    const v = parseFloat(tag.match(re)?.[1] ?? "");
    return v > 0 ? v : null;
  };
  const w = num(/\bwidth="([\d.]+)/);
  const h = num(/\bheight="([\d.]+)/);
  if (w !== null && h !== null) return w / h;
  const vb = tag
    .match(/\bviewBox="([^"]*)"/)?.[1]
    ?.trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  if (vb && vb.length === 4 && (vb[2] as number) > 0 && (vb[3] as number) > 0)
    return (vb[2] as number) / (vb[3] as number);
  return null;
};

// --- icon cache key --------------------------------------------------------

export const iconCacheKey = (
  name: string,
  fg: string,
  bg: string,
  pxW: number,
  pxH: number,
  srcMtimeMs: number,
  transparent = false,
): string =>
  transparent ? `${name}:${fg}:${pxW}x${pxH}|src${srcMtimeMs}|t` : `${name}:${fg}:${bg}:${pxW}x${pxH}|src${srcMtimeMs}`;

// --- svg renderer (resvg-js) ----------------------------------------------

export type SvgRendererKind = "inproc" | null;
export const pickSvgRenderer = (hasInproc: boolean): SvgRendererKind => (hasInproc ? "inproc" : null);

type ResvgCtor = typeof import("@resvg/resvg-js").Resvg;
let inprocResvg: ResvgCtor | null | undefined;
export const loadInprocResvg = (): ResvgCtor | null => {
  if (inprocResvg === undefined) {
    try {
      inprocResvg = require("@resvg/resvg-js").Resvg as ResvgCtor;
    } catch {
      inprocResvg = null;
    }
  }
  return inprocResvg;
};

export const svgRenderer = (): SvgRendererKind => (loadInprocResvg() === null ? null : "inproc");

export const renderInproc = (svg: string, pxW: number, pxH: number, bg?: string): Uint8Array => {
  const R = loadInprocResvg();
  if (!R) throw new Error("resvg-js addon unavailable");
  const probe = new R(svg, { logLevel: "off", font: { loadSystemFonts: false } });
  const zoom = Math.min(pxW / probe.width, pxH / probe.height);
  const r = new R(svg, {
    logLevel: "off",
    font: { loadSystemFonts: false },
    ...(bg === undefined ? {} : { background: bg }),
    fitTo: { mode: "zoom", value: zoom },
  });
  return new Uint8Array(r.render().asPng());
};
