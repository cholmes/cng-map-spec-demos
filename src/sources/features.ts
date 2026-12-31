/**
 * File sources that deliver a single set of features: `geojson`,
 * `flatgeobuf`, `geoparquet`.
 *
 * All three land in the same place — a plain GeoJSON `Feature[]` — because
 * the spec's binding rules say that for a single set of features
 * "`source-layer` is ignored and all style layers that can draw the data
 * apply". One feature array, N deck.gl layers over views of it.
 */

import type { Feature } from 'geojson';
import type { Bbox, Diagnostic, FlatGeobufSource, GeoJsonSource, GeoParquetSource } from '../types.js';

export interface FeatureSet {
  features: Feature[];
  bbox?: Bbox;
  diagnostics: Diagnostic[];
}

/* ------------------------------------------------------------------ *
 * GeoJSON
 * ------------------------------------------------------------------ */

export async function loadGeoJson(
  source: GeoJsonSource,
  scope: string,
  fetcher: (u: string) => Promise<Response> = fetch
): Promise<FeatureSet> {
  const diagnostics: Diagnostic[] = [];
  let json: unknown;
  if (source.data !== undefined) {
    json = source.data;
  } else if (source.href) {
    const res = await fetcher(source.href);
    if (!res.ok) throw new Error(`${source.href}: ${res.status} ${res.statusText}`);
    json = await res.json();
  } else {
    throw new Error('geojson source has neither `href` nor `data`');
  }
  return { features: normaliseGeoJson(json), diagnostics };
}

export function normaliseGeoJson(json: unknown): Feature[] {
  const g = json as { type?: string; features?: Feature[]; geometries?: unknown[] };
  if (g?.type === 'FeatureCollection') return (g.features ?? []).filter(Boolean);
  if (g?.type === 'Feature') return [json as Feature];
  if (g?.type && typeof g.type === 'string') {
    // A bare geometry.
    return [{ type: 'Feature', geometry: json as never, properties: {} }];
  }
  return [];
}

/* ------------------------------------------------------------------ *
 * FlatGeobuf
 * ------------------------------------------------------------------ */

export async function loadFlatGeobuf(
  source: FlatGeobufSource,
  scope: string,
  bbox?: Bbox
): Promise<FeatureSet> {
  const diagnostics: Diagnostic[] = [];
  const { deserialize } = await import('flatgeobuf/geojson');
  const features: Feature[] = [];

  /*
   * flatgeobuf 4.8's URL reader *requires* a `rect`: reading a remote archive
   * without one throws. The map document has no field that means "the part of
   * this file you need now" — the Layer Object's `bbox` is the layer's whole
   * extent, which is what we fall back to, and that reads everything. So the
   * spatial index, which is the reason to publish FlatGeobuf at all, buys this
   * client nothing. A viewport-aware reader would have to ignore the document
   * and re-read on every pan.
   */
  const rectSource = bbox ?? [-180, -90, 180, 90];
  const [minX, minY] = [rectSource[0], rectSource[1]];
  const [maxX, maxY] =
    rectSource.length === 6 ? [rectSource[3], rectSource[4]] : [rectSource[2], rectSource[3]];

  for await (const f of deserialize(source.href, { rect: { minX, minY, maxX, maxY } })) {
    features.push(f as unknown as Feature);
  }

  diagnostics.push({
    scope,
    kind: 'loaded',
    construct: 'flatgeobuf',
    message:
      `read ${features.length} features over the ${bbox ? "layer's declared bbox" : 'whole world'}. ` +
      'FlatGeobuf has a spatial index, but the document has no field for a sub-extent and no ' +
      'size hint, so a client cannot tell whether this read is cheap or ruinous before it starts.'
  });
  return { features, diagnostics };
}

/* ------------------------------------------------------------------ *
 * GeoParquet
 * ------------------------------------------------------------------ */

const GEO_METADATA_KEY = 'geo';

export async function loadGeoParquet(source: GeoParquetSource, scope: string): Promise<FeatureSet> {
  const diagnostics: Diagnostic[] = [];
  const [{ asyncBufferFromUrl, parquetMetadataAsync, parquetReadObjects, toJson }, { compressors }] =
    await Promise.all([import('hyparquet'), import('hyparquet-compressors')]);

  const file = await asyncBufferFromUrl({ url: source.href });
  // Range-reads the footer only: the `geo` metadata names the geometry column
  // before any column data is fetched.
  const metadata = await parquetMetadataAsync(file);

  const kv = (toJson(metadata) as { key_value_metadata?: Array<{ key: string; value?: string }> })
    .key_value_metadata;
  const geoRaw = kv?.find((e) => e.key === GEO_METADATA_KEY)?.value;
  let primaryColumn = 'geometry';
  let encoding = 'WKB';
  let bbox: Bbox | undefined;

  if (geoRaw) {
    try {
      const geo = JSON.parse(geoRaw) as {
        primary_column?: string;
        columns?: Record<string, { encoding?: string; bbox?: number[] }>;
      };
      primaryColumn = geo.primary_column ?? 'geometry';
      const col = geo.columns?.[primaryColumn];
      encoding = col?.encoding ?? 'WKB';
      if (col?.bbox && col.bbox.length >= 4) bbox = col.bbox.slice(0, 4) as Bbox;
    } catch {
      diagnostics.push({
        scope,
        kind: 'loaded',
        construct: 'geoparquet',
        message: 'the file`s `geo` metadata is not valid JSON; assuming a `geometry` column'
      });
    }
  } else {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'geoparquet',
      message:
        'no GeoParquet `geo` key-value metadata; assuming a column named `geometry`. The map ' +
        'document cannot say which column holds geometry, so there is nothing to fall back on.'
    });
  }

  const rows = (await parquetReadObjects({ file, metadata, compressors })) as Array<
    Record<string, unknown>
  >;
  const features: Feature[] = [];
  let undecodable = 0;
  for (const row of rows) {
    const geometry = row[primaryColumn];
    // hyparquet decodes WKB (and native GEOMETRY/GEOGRAPHY logical types) into
    // GeoJSON geometry objects itself, so there is no WKB parser here.
    if (!geometry || typeof geometry !== 'object' || !('type' in geometry)) {
      undecodable++;
      continue;
    }
    const properties: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) if (k !== primaryColumn) properties[k] = v;
    features.push({ type: 'Feature', geometry: geometry as Feature['geometry'], properties });
  }

  if (undecodable > 0) {
    diagnostics.push({
      scope,
      kind: 'approximated',
      construct: `geoparquet encoding ${encoding}`,
      message:
        `${undecodable} of ${rows.length} rows had geometry this client could not decode. ` +
        'GeoArrow-encoded geometry columns are not read.'
    });
  }
  diagnostics.push({
    scope,
    kind: 'loaded',
    construct: 'geoparquet',
    message:
      `read ${features.length} rows in full via hyparquet. The document has no size hint, so ` +
      'there is no way to warn a reader before committing to the download.'
  });
  return { features, bbox, diagnostics };
}

/* ------------------------------------------------------------------ *
 * Filtering for one style layer
 * ------------------------------------------------------------------ */

/**
 * Pre-filter features for one translated style layer.
 *
 * This is where a deck.gl implementation gains something over MapLibre: the
 * `filter` expression and the geometry-type restriction are evaluated in
 * JavaScript, exactly as the MapLibre specification defines them, instead of
 * being compiled into a shader. It is faithful and slow, in that order.
 */
export function selectFeatures(
  features: Feature[],
  geometryTypes: string[],
  filter: ((f: Feature, zoom: number) => boolean) | null,
  zoom: number
): Feature[] {
  const want = new Set(geometryTypes);
  const out: Feature[] = [];
  for (const f of features) {
    const t = f.geometry?.type;
    if (!t || !want.has(t)) continue;
    if (filter && !filter(f, zoom)) continue;
    out.push(f);
  }
  return out;
}
