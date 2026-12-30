// Local files on the map.
//
// The spec's Known gaps: "A layer backed by a local file (drag-and-drop) has
// no document representation: only inline `geojson` can be embedded. Editors
// MUST warn that such layers are dropped (or must be uploaded) when the map is
// shared."
//
// So a dropped file becomes a layer whose `source.href` is a `local:` URL and
// whose `source.local` is true. The bytes live in a process-local registry
// keyed by the same ref — the pattern @cngeo/maplibre uses for a dropped
// Iceberg table (`{ local: true, ref }` plus a `provide*()` registry). Export
// and share consult `localLayers()` and warn or drop.

import type { Layer, Source } from './types.ts';

export const LOCAL_SCHEME = 'local:';

const PROVIDED = new Map<string, Blob>();

/** Register a dropped file's bytes under `ref`. Returns an unregister function. */
export function provideLocalFile(ref: string, blob: Blob): () => void {
  PROVIDED.set(ref, blob);
  return () => {
    PROVIDED.delete(ref);
  };
}

export function providedLocalFile(ref: string): Blob | null {
  return PROVIDED.get(ref) ?? null;
}

/** The ref inside a `local:<ref>` href, or null. */
export function localRef(href: string | undefined): string | null {
  if (typeof href !== 'string' || !href.startsWith(LOCAL_SCHEME)) return null;
  return href.slice(LOCAL_SCHEME.length) || null;
}

export function localHref(ref: string): string {
  return `${LOCAL_SCHEME}${ref}`;
}

/** What a dropped filename means, by extension. `null` for anything unknown. */
export function sourceTypeForFilename(name: string): Source['type'] | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.geojson') || lower.endsWith('.json') || lower.endsWith('.geojsonl') || lower.endsWith('.ndjson')) return 'geojson';
  if (lower.endsWith('.fgb')) return 'flatgeobuf';
  if (lower.endsWith('.parquet') || lower.endsWith('.geoparquet')) return 'geoparquet';
  if (lower.endsWith('.pmtiles')) return 'pmtiles';
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return 'cog';
  return null;
}

/** An id safe inside a MapLibre layer id and unique enough for one session. */
export function refFor(name: string): string {
  const slug = name.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'file';
  return `${slug}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * A Layer Object for a dropped file. `geojson` carries its features inline (the
 * one local form the spec can represent); every other format points at the
 * `local:` ref.
 */
export function layerForLocalFile(name: string, type: Source['type'], ref: string, inlineGeoJson?: Record<string, unknown>): Layer {
  const title = name.replace(/\.[^.]+$/, '');
  if (type === 'geojson' && inlineGeoJson) {
    return { id: ref, title, source: { type: 'geojson', data: inlineGeoJson, local: true } };
  }
  const source: Source = { type, href: localHref(ref), local: true } as Source;
  if (type === 'pmtiles') (source as Record<string, unknown>)['data_type'] = 'vector';
  return { id: ref, title, source };
}

/** True when the layer's bytes are only in this browser session. */
export function isLocalLayer(layer: Layer): boolean {
  return layer.source.local === true;
}

/**
 * What to tell the user before a share or download: which layers will not
 * survive, and which are inlined instead.
 */
export function localWarning(layers: Layer[]): string | null {
  const local = layers.filter(isLocalLayer);
  if (!local.length) return null;
  const inlined = local.filter((l) => l.source.type === 'geojson' && l.source['data'] !== undefined);
  const dropped = local.filter((l) => !inlined.includes(l));
  const parts: string[] = [];
  if (inlined.length) parts.push(`${inlined.length} dropped GeoJSON ${inlined.length === 1 ? 'file is' : 'files are'} embedded in the document`);
  if (dropped.length) {
    parts.push(
      `${dropped.length} local ${dropped.length === 1 ? 'file' : 'files'} (${dropped.map((l) => l.title ?? l.id).join(', ')}) cannot be shared — ` +
        'upload them somewhere with a URL first, or they will be missing for anyone who opens this map',
    );
  }
  return parts.join('; ') + '.';
}

/** A copy of the document's layers with unshareable local layers removed. */
export function withoutLocalLayers<T extends { layers?: Layer[]; basemap?: Layer }>(doc: T): T {
  const out = structuredClone(doc);
  if (Array.isArray(out.layers)) {
    out.layers = out.layers.filter((l) => !isLocalLayer(l) || (l.source.type === 'geojson' && l.source['data'] !== undefined));
  }
  if (out.basemap && isLocalLayer(out.basemap)) delete out.basemap;
  return out;
}
