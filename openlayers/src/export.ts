import type Map from 'ol/Map.js';
import { toLonLat } from 'ol/proj.js';
import type { LayerObject, MapDocument, MapView } from './types.js';
import { normalizePopupFields } from './popup.js';
import { resolveHref } from './resolve.js';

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
export function getCurrentView(map: Map): (MapView & { center: [number, number]; zoom: number }) | undefined {
  const view = map.getView();
  const center = view.getCenter();
  const zoom = view.getZoom();
  if (!center || zoom === undefined) return undefined;
  const [lon, lat] = toLonLat(center, view.getProjection());
  const out: MapView & { center: [number, number]; zoom: number } = {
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
 * back) and per-layer `visible` written back from `visibility` (keyed by
 * layer id; `true` removes the field since the spec default is `true`).
 *
 * **References are absolutized** against `baseUrl` (the document's own
 * base — pass `applyMapDocument`'s `baseUrl` back in): "Clients that fork
 * or re-save a map to a new location MUST absolutize all relative
 * references first", and an export is exactly that re-save. Every `href`
 * key at any depth is walked, plus `thumbnail`, "named explicitly" by the
 * spec "because it is the one reference that is not under an `href` key";
 * `data:` URIs are skipped and template braces survive the trip (see
 * `resolveHref`). Exporting with no base leaves relative references as
 * they are — there is nothing to resolve them against — and says so.
 *
 * **The thumbnail is always dropped.** "A fork inherits `thumbnail` from
 * its parent, so until it is saved its card shows a picture of a map that
 * no longer exists — including layers the forker removed. A client that
 * forks a map SHOULD drop `thumbnail` or regenerate it, and MUST NOT
 * carry it over as the fork's own." This library cannot render a preview,
 * so it drops.
 *
 * Publishers MUST NOT write the 0.1.0 legacy spellings, so the export
 * also migrates them: `extent.minzoom`/`extent.maxzoom` become
 * `extent.zoom_range` (all inclusive, a direct copy; a missing end
 * defaults to the schema's 0/24 bounds), and `popup.trigger` is removed
 * — `trigger: "hover"` becomes a `tooltip` (an explicit `tooltip` wins).
 *
 * `warnings` lists what the exporter could not carry — per "Exporter
 * conformance", an exporter "MUST surface a list of what did not survive".
 */
export function exportMapDocument(
  doc: MapDocument,
  opts: { view?: MapView; visibility?: Record<string, boolean>; baseUrl?: string } = {},
): MapDocument {
  return exportMapDocumentWithReport(doc, opts).doc;
}

/** `exportMapDocument` plus the list of what did not survive the export. */
export function exportMapDocumentWithReport(
  doc: MapDocument,
  opts: { view?: MapView; visibility?: Record<string, boolean>; baseUrl?: string } = {},
): { doc: MapDocument; warnings: string[] } {
  const out = JSON.parse(JSON.stringify(doc)) as MapDocument;
  const warnings: string[] = [];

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

  if (typeof out.thumbnail === 'string') {
    delete out.thumbnail;
    warnings.push('export: "thumbnail" is dropped — it pictures the document as it was, and this library cannot regenerate one.');
  }

  if (opts.baseUrl) absolutizeRefs(out, opts.baseUrl);
  else if (hasRelativeRef(out)) {
    warnings.push(
      'export: relative references are left as written — no base URL was given to absolutize them against. A document shared without a retrieval URL MUST use absolute references; pass applyMapDocument\'s `baseUrl` to exportMapDocument.',
    );
  }

  if (out.extent && (out.extent.minzoom !== undefined || out.extent.maxzoom !== undefined)) {
    if (!out.extent.zoom_range) {
      out.extent.zoom_range = [out.extent.minzoom ?? 0, out.extent.maxzoom ?? 24];
    }
    delete out.extent.minzoom;
    delete out.extent.maxzoom;
  }

  if (out.basemap) migrateTrigger(out.basemap);
  for (const layer of out.layers ?? []) migrateTrigger(layer);

  return { doc: out, warnings };
}

/** Keys whose string value is a reference to absolutize. `thumbnail` is the one that is not an `href`. */
const REF_KEYS = new Set(['href', 'thumbnail', 'template', 'sprite', 'glyphs']);

function isRelativeRef(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !/^[a-z][a-z0-9+.-]*:/i.test(value) && !value.startsWith('//');
}

/** Rewrite every `href`-keyed reference (and `thumbnail`) in place, at any depth. */
function absolutizeRefs(node: unknown, baseUrl: string): void {
  if (Array.isArray(node)) {
    for (const item of node) absolutizeRefs(item, baseUrl);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  const record = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (REF_KEYS.has(key) && isRelativeRef(value)) record[key] = resolveHref(value, baseUrl);
    else absolutizeRefs(value, baseUrl);
  }
}

function hasRelativeRef(node: unknown): boolean {
  if (Array.isArray(node)) return node.some((item) => hasRelativeRef(item));
  if (typeof node !== 'object' || node === null) return false;
  return Object.entries(node as Record<string, unknown>).some(([key, value]) =>
    REF_KEYS.has(key) && isRelativeRef(value) ? true : hasRelativeRef(value),
  );
}

/** Rewrite a layer's removed `popup.trigger` as the current spec's `popup`/`tooltip` pair, in place. */
function migrateTrigger(layer: LayerObject): void {
  if (!layer.popup && !layer.tooltip) return;
  const { popup, tooltip } = normalizePopupFields(layer);
  if (popup) layer.popup = popup;
  else delete layer.popup;
  if (tooltip) layer.tooltip = tooltip;
  else delete layer.tooltip;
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
 * object, and a `layers` array **if it has one** — `layers` "MAY be
 * omitted or empty — a map with no layers and no basemap is a valid blank
 * canvas (editors start there), shown as an empty world", so requiring it
 * rejected documents the spec calls valid. Throws terse errors suitable
 * for UI.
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
  if (doc.layers !== undefined && !Array.isArray(doc.layers)) {
    throw new Error('not a map document: layers is not an array');
  }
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
