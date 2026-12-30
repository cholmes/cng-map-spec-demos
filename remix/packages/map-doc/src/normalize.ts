// Legacy-alias normalization.
//
// Two 0.1.0 spellings survive as read-only aliases in the current spec:
//
//   extent.minzoom/maxzoom → extent.zoom_range: [min, max] (both inclusive)
//   popup.trigger          → removed; trigger: "hover" reads as a `tooltip`
//
// "Clients MAY read the 0.1.0 spelling as a legacy alias; publishers MUST NOT
// write it." This client reads the alias here, once, at document ingress, so
// every save, fork, share link and export downstream writes only the current
// spelling without each sink having to know the history.

import type { Extent, Layer, MapDocument, Popup } from './types.ts';

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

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
  if (doc.basemap) normalizeLayer(doc.basemap);
  if (Array.isArray(doc.layers)) for (const layer of doc.layers) normalizeLayer(layer);
  return doc;
}
