import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { pngFromProc } from "./decoders";
import { magickFitTail } from "./decoders";
import { embeddedIconTexts, loadInprocResvg, renderInproc, svgAssetPath, svgRenderer } from "./registry";

const SVG_ROOT_OPEN = /<svg\b([^>]*)>/i;
const SVG_GEOMETRY_ATTR = /\s*\b(?:x|y|width|height|viewBox|preserveAspectRatio)\s*=\s*(?:"[^"]*"|'[^']*')/gi;

export type LetterboxPlan = {
  svg: string;
  artW: number;
  artH: number;
  offsetX: number;
  offsetY: number;
};

export const planLetterboxedSvg = (
  svg: string,
  probeW: number,
  probeH: number,
  pxW: number,
  pxH: number,
): LetterboxPlan | null => {
  if (!(probeW > 0 && probeH > 0 && pxW > 0 && pxH > 0)) return null;
  const zoom = Math.min(pxW / probeW, pxH / probeH);
  const artW = probeW * zoom;
  const artH = probeH * zoom;
  if (Math.abs(artW - pxW) < 0.01 && Math.abs(artH - pxH) < 0.01) return null;
  const open = svg.match(SVG_ROOT_OPEN);
  if (!open || open.index === undefined) return null;
  const attrs = open[1] ?? "";
  const close = svg.lastIndexOf("</svg>");
  if (close < open.index + open[0].length) return null;
  const inner = svg.slice(open.index + open[0].length, close);
  const kept = attrs.replace(SVG_GEOMETRY_ATTR, "").trim();
  const viewBox = attrs.match(/\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const par = attrs.match(/\bpreserveAspectRatio\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const vb = (viewBox?.[1] ?? viewBox?.[2])?.trim() || `0 0 ${probeW} ${probeH}`;
  const aspect = (par?.[1] ?? par?.[2])?.trim() || "xMidYMid meet";
  const offsetX = (pxW - artW) / 2;
  const offsetY = (pxH - artH) / 2;
  const nested =
    `<svg${kept ? ` ${kept}` : ""} x="${offsetX}" y="${offsetY}" width="${artW}" height="${artH}"` +
    ` viewBox="${vb}" preserveAspectRatio="${aspect}">${inner}</svg>`;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${pxW}" height="${pxH}" viewBox="0 0 ${pxW} ${pxH}">${nested}</svg>`,
    artW,
    artH,
    offsetX,
    offsetY,
  };
};

export const renderInprocExact = (svg: string, pxW: number, pxH: number, bg?: string): Uint8Array => {
  const RR = loadInprocResvg();
  if (!RR) throw new Error("resvg-js addon unavailable");
  const probe = new RR(svg, { logLevel: "off", font: { loadSystemFonts: false } });
  const plan = planLetterboxedSvg(svg, probe.width, probe.height, pxW, pxH);
  if (!plan) return renderInproc(svg, pxW, pxH, bg);
  const r = new RR(plan.svg, {
    logLevel: "off",
    font: { loadSystemFonts: false },
    ...(bg === undefined ? {} : { background: bg }),
  });
  return new Uint8Array(r.render().asPng());
};

export const rasterizeSvg = async (
  name: string,
  fg: string,
  bg: string,
  pxW: number,
  pxH: number,
  transparent = false,
): Promise<Uint8Array> => {
  if (!svgRenderer()) throw new Error("no SVG rasterizer available (bun add @resvg/resvg-js)");
  const svg = (await embeddedIconTexts()).get(name) ?? readFileSync(svgAssetPath(name), "utf8");
  const tinted = /#[0-9a-fA-F]{6}/.test(svg)
    ? svg.replace(/#[0-9a-fA-F]{6}/g, fg)
    : svg.replace(/<svg\b/, `<svg fill="${fg}"`);
  return renderInprocExact(tinted, pxW, pxH, transparent ? undefined : bg);
};

export const renderVectorPng = (p: string, pxW: number, pxH: number, bg: string): Promise<Uint8Array> => {
  const magick = () => pngFromProc(spawn("magick", ["-density", "192", ...magickFitTail(p, pxW, pxH, bg)]), "magick");
  return Promise.resolve()
    .then(() => renderInproc(readFileSync(p, "utf8"), pxW, pxH, bg))
    .catch(magick);
};
