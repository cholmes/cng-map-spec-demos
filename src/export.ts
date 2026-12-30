import type Map from 'ol/Map.js';
import { toLonLat } from 'ol/proj.js';
import type { MapDocument, MapView } from './types.js';

/**
 * Read the current camera off an `ol/Map` as a spec `view` object.
 *
 * The OL view's center is in the view projection (Web Mercator by
 * default); the spec's `view.center` is lon/lat WGS 84, so the center is
 * converted with `toLonLat` against the view's own projection. Zoom
 * passes through unconverted — OL's default view already uses the
 * WebMercatorQuad zoom convention the spec is defined against (see
 * `zoom.ts`). OL `rotation` (radians, counter-clockwise) becomes spec
 * `bearing` (degrees, clockwise): `bearing = -rotation * 180 / PI`.
 */
export function getCurrentView(map: Map): MapView | undefined {
  const view = map.getView();
  const center = view.getCenter();
  const zoom = view.getZoom();
  if (!center || zoom === undefined) return undefined;
  const [lon, lat] = toLonLat(center, view.getProjection());
  const out: MapView = {
    center: [round(lon, 6), round(lat, 6)],
    zoom: round(zoom, 2),
  };
  const bearing = round((-view.getRotation() * 180) / Math.PI, 2);
  if (bearing !== 0) out.bearing = normalizeBearing(bearing);
  return out;
}

/**
 * Produce an export copy of a map document: a deep clone with the given
 * view written into `view` (center/zoom/bearing replace the loaded
 * values; a loaded `pitch` is preserved, since OL has no pitch to read
 * back), per-layer `visible` written back from `visibility` (keyed by
 * layer id; `true` removes the field since the spec default is `true`),
 * and any data-URI `thumbnail` stripped.
 */
export function exportMapDocument(
  doc: MapDocument,
  opts: { view?: MapView; visibility?: Record<string, boolean> } = {},
): MapDocument {
  const out = JSON.parse(JSON.stringify(doc)) as MapDocument;

  if (opts.view) {
    const pitch = out.view?.pitch;
    out.view = { ...opts.view };
    if (pitch !== undefined && out.view.pitch === undefined) out.view.pitch = pitch;
  }

  if (opts.visibility) {
    for (const layer of out.layers ?? []) {
      const v = opts.visibility[layer.id];
      if (v === undefined) continue;
      if (v) delete layer.visible;
      else layer.visible = false;
    }
  }

  if (typeof out.thumbnail === 'string' && out.thumbnail.startsWith('data:')) delete out.thumbnail;

  return out;
}

/** Pretty-print a map document: 2-space indent, trailing newline. */
export function serializeMapDocument(doc: MapDocument): string {
  return JSON.stringify(doc, null, 2) + '\n';
}

/** Slug for a download filename: `<slugified-title>.map.json`. */
export function slugifyTitle(title: string | undefined): string {
  const slug = (title ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'map';
}

/**
 * Parse text as a map document with minimal validation: valid JSON, an
 * object, with a `layers` array. Throws terse errors suitable for UI.
 */
export function parseMapDocument(text: string): MapDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('not a map document: not an object');
  }
  const doc = parsed as MapDocument;
  if (!Array.isArray(doc.layers)) throw new Error('not a map document: layers missing');
  return doc;
}

function round(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

function normalizeBearing(b: number): number {
  const n = ((b % 360) + 360) % 360;
  return n > 180 ? n - 360 : n;
}
