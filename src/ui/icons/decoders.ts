import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { extractImagesAsPng } from "@humanwhocodes/ico-to-png";
import { PNG } from "pngjs";
import * as UTIF from "utif2";
import { extOf } from "../../fs/filetype";
import { isDarwin, qlmanageThumbArgs, sipsThumbArgs } from "../../fs/darwin";

const MAX_PROC_CAPTURE = 256 * 1024;

export const pngFromProc = (
  proc: ChildProcessWithoutNullStreams,
  tool: string,
  timeoutMs = 30_000,
): Promise<Uint8Array> =>
  new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let retained = 0;
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      settle(() => reject(new Error(`${tool} timed out`)));
    }, timeoutMs);
    proc.stdout.on("data", (c: Buffer) => {
      if (settled) return;
      const room = MAX_PROC_CAPTURE - retained;
      if (c.length > room) {
        // Over the cap: the retained prefix is a truncated PNG, and callers
        // cache resolved bytes — fail loudly instead of poisoning both caches.
        try {
          proc.kill("SIGKILL");
        } catch {}
        settle(() => reject(new Error(`${tool} output exceeded ${MAX_PROC_CAPTURE} bytes`)));
        return;
      }
      chunks.push(c);
      retained += c.length;
    });
    proc.stderr.resume();
    proc.on("error", (err) => settle(() => reject(err)));
    proc.on("close", (code) =>
      settle(() =>
        code === 0 && chunks.length > 0
          ? resolve(new Uint8Array(Buffer.concat(chunks)))
          : reject(new Error(`${tool} exited ${code}`)),
      ),
    );
  });

export const magickFitTail = (p: string, pxW: number, pxH: number, bg: string): string[] => [
  p,
  "-auto-orient",
  "-background",
  bg,
  "-alpha",
  "remove",
  "-alpha",
  "off",
  "-thumbnail",
  `${pxW}x${pxH}`,
  "png:-",
];

const runToFile = async (tool: string, args: string[]): Promise<void> => {
  const proc = Bun.spawn([tool, ...args], { stdout: "ignore", stderr: "ignore", stdin: "ignore", timeout: 30_000 });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`${tool} exited ${code}`);
};

export type RasterLane = "ico" | "tiff" | "heic";
export const rasterLaneFor = (p: string): RasterLane | null => {
  const ext = extOf(p);
  if (ext === "ico" || ext === "cur") return "ico";
  if (ext === "tif" || ext === "tiff") return "tiff";
  if (ext === "heic" || ext === "heif") return "heic";
  return null;
};

export const RASTER_FILE_LIMIT = 256 * 1024 * 1024;
export const rasterFileTooLarge = (p: string): boolean => {
  try {
    return (statSync(p, { throwIfNoEntry: false })?.size ?? 0) > RASTER_FILE_LIMIT;
  } catch {
    return false;
  }
};

const bunResizeBytes = async (pngBytes: Uint8Array, pxW: number, pxH: number): Promise<Uint8Array> =>
  new Bun.Image(pngBytes, { autoOrient: true })
    .resize(pxW * 2, pxH * 2, { fit: "inside" })
    .png()
    .bytes();

const rgbaToPng = (data: Uint8Array | Uint8ClampedArray, w: number, h: number): Uint8Array => {
  const png = new PNG({ width: w, height: h });
  png.data = Buffer.from(data);
  return PNG.sync.write(png);
};

const renderIcoPng = async (p: string, pxW: number, pxH: number): Promise<Uint8Array> => {
  const imgs = extractImagesAsPng(new Uint8Array(readFileSync(p)));
  const best = imgs.sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!best) throw new Error(`no images in ICO: ${p}`);
  return bunResizeBytes(best.data, pxW, pxH);
};

const renderTiffPng = async (p: string, pxW: number, pxH: number): Promise<Uint8Array> => {
  const buf = readFileSync(p);
  const ifd = UTIF.decode(buf)[0];
  if (!ifd) throw new Error(`no IFD in TIFF: ${p}`);
  UTIF.decodeImage(buf, ifd);
  return bunResizeBytes(rgbaToPng(UTIF.toRGBA8(ifd), ifd.width, ifd.height), pxW, pxH);
};

let heicDecodeP: Promise<typeof import("heic-decode")["default"]> | null = null;
const renderHeicPng = async (p: string, pxW: number, pxH: number): Promise<Uint8Array> => {
  heicDecodeP ??= import("heic-decode").then((m) => m.default);
  const { width, height, data } = await (await heicDecodeP)({ buffer: readFileSync(p) });
  return bunResizeBytes(rgbaToPng(data, width, height), pxW, pxH);
};

const renderRasterBunImage = async (p: string, pxW: number, pxH: number): Promise<Uint8Array> =>
  new Bun.Image(p, { autoOrient: true })
    .resize(pxW * 2, pxH * 2, { fit: "inside" })
    .png()
    .bytes();

const renderSipsPng = async (p: string, pxW: number, pxH: number): Promise<Uint8Array> => {
  if (!isDarwin()) throw new Error(`sips fallback is macOS-only: ${p}`);
  const dir = await mkdtemp(path.join(os.tmpdir(), "tfm-sips-"));
  const tmp = path.join(dir, "thumb.png");
  try {
    await runToFile("/usr/bin/sips", sipsThumbArgs(p, tmp, Math.max(pxW, pxH) * 2));
    return bunResizeBytes(new Uint8Array(readFileSync(tmp)), pxW, pxH);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

export const renderQlmanagePng = async (p: string, pxW: number, pxH: number): Promise<Uint8Array> => {
  if (!isDarwin()) throw new Error(`qlmanage fallback is macOS-only: ${p}`);
  const dir = await mkdtemp(path.join(os.tmpdir(), "tfm-ql-"));
  try {
    await runToFile("/usr/bin/qlmanage", qlmanageThumbArgs(512, dir, p));
    const names = (await readdir(dir)).filter((n) => n.toLowerCase().endsWith(".png")).sort();
    const hit = names[0];
    if (!hit) throw new Error(`qlmanage produced no thumbnail: ${p}`);
    return bunResizeBytes(new Uint8Array(readFileSync(path.join(dir, hit))), pxW, pxH);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

let qlmanageAvail: boolean | undefined;
export const hasQlmanage = (): boolean =>
  (qlmanageAvail ??= (() => {
    try {
      return Bun.which("qlmanage") !== null;
    } catch {
      return false;
    }
  })());

export const renderRasterPng = (p: string, pxW: number, pxH: number, bg: string): Promise<Uint8Array> => {
  const magick = (): Promise<Uint8Array> =>
    pngFromProc(
      spawn("magick", ["-define", `jpeg:size=${pxW * 2}x${pxH * 2}`, ...magickFitTail(p, pxW, pxH, bg)]),
      "magick",
    );
  const sips = (): Promise<Uint8Array> => renderSipsPng(p, pxW, pxH);
  if (rasterFileTooLarge(p)) return magick().catch(sips);
  switch (rasterLaneFor(p)) {
    case "ico":
      return renderRasterBunImage(p, pxW, pxH).catch(() => renderIcoPng(p, pxW, pxH).catch(magick).catch(sips));
    case "tiff":
      return renderRasterBunImage(p, pxW, pxH).catch(() => renderTiffPng(p, pxW, pxH).catch(magick).catch(sips));
    case "heic":
      return renderRasterBunImage(p, pxW, pxH)
        .catch(magick)
        .catch(sips)
        .catch(() => renderHeicPng(p, pxW, pxH));
    default:
      return renderRasterBunImage(p, pxW, pxH).catch(magick).catch(sips);
  }
};
