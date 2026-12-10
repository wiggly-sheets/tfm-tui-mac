// Barrel re-export of the split icon modules. All prior exports preserved.
export {
  THUMB_MAX_BYTES,
  loadEmbeddedIcons,
  warmEmbeddedIcons,
  OUTLINE_ICONS,
  resolveIconName,
  svgSourceMtime,
  svgAspect,
  iconCacheKey,
  pickSvgRenderer,
} from "./icons/registry";
export type { SvgRendererKind } from "./icons/registry";

export type { LetterboxPlan } from "./icons/svg-raster";
export { planLetterboxedSvg } from "./icons/svg-raster";

export { lruGet, lruSet, iconPng, brandPng, glyphPng, clearGlyphCaches } from "./icons/raster-cache";

export { pngFromProc, magickFitTail } from "./icons/decoders";
export type { RasterLane } from "./icons/decoders";
export { rasterLaneFor, RASTER_FILE_LIMIT, rasterFileTooLarge } from "./icons/decoders";

export {
  canThumbVideo,
  videoThumbFilter,
  THUMB_COOL_MS,
  thumbCooloffMs,
  thumbCacheKey,
  thumbPng,
} from "./icons/thumbs";

export { clearIconCaches, clearFailedThumbs } from "./icons/raster-cache";
