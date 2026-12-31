// Legacy-alias normalization.
//
// Two 0.1.0 spellings survive as read-only aliases in the current spec:
//
//   extent.minzoom/maxzoom → extent.zoom_range: [min, max] (both inclusive)
//   popup.trigger          → removed; trigger: "hover" reads as a `tooltip`
//
// And one aliased authority code, which is not legacy but Esri's:
//
//   102100 / EPSG:102100   → EPSG:3857 ("`102100` MUST be read as
//                            `EPSG:3857`. It is Esri's code for Web Mercator
//                            and appears throughout ArcGIS Web Map JSON")
//
// "Clients MAY read the 0.1.0 spelling as a legacy alias; publishers MUST NOT
// write it." This client reads the alias here, once, at document ingress, so
// every save, fork, share link and export downstream writes only the current
// spelling without each sink having to know the history.

import type { Extent, Layer, MapDocument, Popup, Source } from './types.ts';

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Web Mercator as Esri spells it, in every spelling a document uses. */
const WEB_MERCATOR_ALIASES = new Set(['102100', 'epsg:102100', 'esri:102100', '3857']);

/**
 * An authority code with Esri's Web Mercator aliased to `EPSG:3857`.
 * Anything else — including a code this client cannot project — is returned
 * untouched, per the unknown-fields rule.
 */
export function normalizeCrsCode(code: string): string {
  return WEB_MERCATOR_ALIASES.has(code.trim().toLowerCase()) ? 'EPSG:3857' : code;
}

function normalizeSourceCrs(source: Source | undefined): void {
  if (!source || typeof source !== 'object') return;
  if (typeof source.crs === 'string') source.crs = normalizeCrsCode(source.crs);
  for (const alternate of source.alternates ?? []) normalizeSourceCrs(alternate);
}

/** The extent's zoom bounds, reading `zoom_range` first, then the 0.1.0 legacy spelling. */
export function extentZoomRange(extent: Extent | undefined): { min?: number; max?: number } {
  if (!extent || typeof extent !== 'object') return {};
  const range = extent.zoom_range;
  if (Array.isArray(range)) {
    return { ...(isNum(range[0]) ? { min: range[0] } : {}), ...(isNum(range[1]) ? { max: range[1] } : {}) };
  }
  return { ...(isNum(extent.minzoom) ? { min: extent.minzoom } : {}), ...(isNum(extent.maxzoom) ? { max: extent.maxzoom } : {}) };
}

function normalizeLayer(layer: Layer): void {
  normalizeSourceCrs(layer.source);
  const popup = layer.popup;
  if (!popup || typeof popup !== 'object' || popup.trigger === undefined) return;
  const { trigger, ...rest } = popup;
  if (trigger === 'hover') {
    // The 0.1.0 hover popup is today's tooltip. An authored `tooltip` wins.
    if (layer.tooltip === undefined) layer.tooltip = rest as Popup;
    delete layer.popup;
  } else {
    // `click` (or anything else) was the default behavior; just drop the field.
    layer.popup = rest as Popup;
  }
}

/**
 * Rewrite 0.1.0 legacy spellings into their current form, in place.
 * Returns the same document. Every other field — known or unknown — is
 * untouched, per the unknown-fields rule.
 */
export function normalizeMapDocument<T extends MapDocument>(doc: T): T {
  const extent = doc.extent;
  if (extent && typeof extent === 'object') {
    const hasLegacy = isNum(extent.minzoom) || isNum(extent.maxzoom);
    if (hasLegacy && !Array.isArray(extent.zoom_range)) {
      // Both ends are required in `zoom_range`; a missing legacy end was the
      // renderer default, which the validator's 0..24 range spells out.
      extent.zoom_range = [isNum(extent.minzoom) ? extent.minzoom : 0, isNum(extent.maxzoom) ? extent.maxzoom : 24];
    }
    delete extent.minzoom;
    delete extent.maxzoom;
  }
  const projection = doc.projection;
  if (typeof projection === 'string') doc.projection = normalizeCrsCode(projection);
  else if (projection && typeof projection === 'object' && typeof projection.code === 'string') {
    projection.code = normalizeCrsCode(projection.code);
  }
  if (doc.basemap) normalizeLayer(doc.basemap);
  if (Array.isArray(doc.layers)) for (const layer of doc.layers) normalizeLayer(layer);
  return doc;
}
