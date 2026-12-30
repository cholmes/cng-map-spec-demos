/**
 * Import/export helpers: a map document back out of a live map.
 *
 * Pure functions, so the round-trip is testable under Node. The camera is
 * read through `CameraLike`, the four getters MapLibre's `Map` (and deck.gl's
 * MapLibre-backed view state) already expose.
 */

import type { MapDocument, View } from './types.js';

/** The slice of a MapLibre `Map` the exporter reads. */
export interface CameraLike {
  getCenter(): { lng: number; lat: number };
  getZoom(): number;
  getBearing(): number;
  getPitch(): number;
}

/**
 * Read the current camera as a spec `view` object.
 *
 * MapLibre's zoom already follows the WebMercatorQuad convention the spec is
 * defined against (and `applyMapDocument` feeds `view.zoom` straight into
 * `jumpTo`), so zoom passes through unconverted: a document exported here
 * reloads at the same camera. Center is rounded to 6 decimals (~0.1 m), zoom
 * to 2; bearing and pitch are written only when nonzero, the spec defaults.
 */
export function getCurrentView(map: CameraLike): View {
  const { lng, lat } = map.getCenter();
  const out: View = {
    center: [round(lng, 6), round(lat, 6)],
    zoom: round(map.getZoom(), 2)
  };
  const bearing = round(normalizeBearing(map.getBearing()), 2);
  if (bearing !== 0) out.bearing = bearing;
  const pitch = round(map.getPitch(), 2);
  if (pitch !== 0) out.pitch = pitch;
  return out;
}

/**
 * Produce an export copy of a map document: a deep clone with the given view
 * written into `view`, per-layer `visible` written back from `visibility`
 * (keyed by layer id; `true` removes the field since the spec default is
 * `true`), and any data-URI `thumbnail` stripped.
 */
export function exportMapDocument(
  doc: MapDocument,
  opts: { view?: View; visibility?: Record<string, boolean> } = {}
): MapDocument {
  const out = JSON.parse(JSON.stringify(doc)) as MapDocument;

  if (opts.view) out.view = { ...opts.view };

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

/** Fold into (-180, 180], so a full spin exports as its small equivalent. */
function normalizeBearing(b: number): number {
  const n = ((b % 360) + 360) % 360;
  return n > 180 ? n - 360 : n;
}
