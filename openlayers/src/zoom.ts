/**
 * Zoom/resolution semantics.
 *
 * The spec defines `view.zoom` and every `minzoom`/`maxzoom` field against
 * the WebMercatorQuad tiling scheme, regardless of display projection
 * (README "Map Object" table, `projection` field). OpenLayers' default
 * `View` (no explicit `resolutions`, projection `EPSG:3857`) already uses
 * that exact tiling scheme: zoom 0 = one 256px tile covering the world,
 * resolution halving each level, origin at the Mercator extent's corner.
 * So spec zoom numbers can be passed straight through to `ol/View` as
 * `zoom`, `minZoom`, `maxZoom` with NO conversion — this is the single
 * biggest "OpenLayers is a strong fit" point for this spec: a MapLibre
 * client already works this way too, but the STAC maps extension's
 * `min_resolution`/`max_resolution` (ground meters/px) would need the
 * spec's own conversion formula to get here. See README "Resolution note".
 *
 * Layer-level `minzoom`/`maxzoom`, however, need a translation:
 *
 *   spec:  visible iff  minzoom <= zoom < maxzoom   (min inclusive, max exclusive)
 *   ol:    visible iff  olMinZoom < zoom <= olMaxZoom (min exclusive, max inclusive)
 *          (see ol/layer/BaseLayer `minZoom`/`maxZoom` docs; OL's own
 *          "layer-zoom-limits" example states this explicitly.)
 *
 * Both schemes allow fractional zoom (OL resolutions are continuous), so
 * there's no exact single-point translation; we nudge by a small epsilon
 * so that an integer-zoom boundary (the common case — zoom buttons step by
 * whole numbers) lands on the spec's side of the line:
 *
 *   olMinZoom = minzoom - EPS   (so zoom === minzoom is visible, as spec requires)
 *   olMaxZoom = maxzoom - EPS   (so zoom === maxzoom is NOT visible, as spec requires)
 */
const ZOOM_EPSILON = 1e-6;

export function specMinZoomToOl(minzoom: number | undefined): number | undefined {
  if (minzoom === undefined) return undefined;
  return minzoom - ZOOM_EPSILON;
}

export function specMaxZoomToOl(maxzoom: number | undefined): number | undefined {
  if (maxzoom === undefined) return undefined;
  return maxzoom - ZOOM_EPSILON;
}

/**
 * `extent.zoom_range: [min, max]` (navigation constraints) is spec-inclusive
 * on both ends ("the reader can zoom *to* this level"), which matches
 * `ol/View`'s own `minZoom`/`maxZoom` constructor options (the reachable
 * zoom range is inclusive on both ends there too) — no epsilon needed.
 *
 * The 0.1.0 spelling `extent.minzoom`/`extent.maxzoom` (also both
 * inclusive) is read as a legacy alias, per the spec's "clients MAY read
 * the old spelling" license; `zoom_range` wins when both are present.
 * Publishers MUST NOT write the old spelling — see `exportMapDocument`.
 */
export function specExtentZoomToOlView(
  extent?: { zoom_range?: [number, number]; minzoom?: number; maxzoom?: number },
): { minZoom?: number; maxZoom?: number } {
  if (!extent) return { minZoom: undefined, maxZoom: undefined };
  if (extent.zoom_range) return { minZoom: extent.zoom_range[0], maxZoom: extent.zoom_range[1] };
  return { minZoom: extent.minzoom, maxZoom: extent.maxzoom };
}

/** WebMercatorQuad resolution (m/px) at a given zoom, per the spec's inline-profile conversion note. */
export function resolutionAtZoom(zoom: number, latitudeDeg = 0): number {
  const base = 156543.03392804097; // 2 * pi * 6378137 / 256
  return (base * Math.cos((latitudeDeg * Math.PI) / 180)) / Math.pow(2, zoom);
}
