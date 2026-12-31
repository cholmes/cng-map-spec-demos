// Reading the spec's file sources into GeoJSON a MapLibre source can hold.
//
// `geojson` is a fetch. `flatgeobuf` is the `flatgeobuf` package. `geoparquet`
// is hyparquet plus map-doc's row decoder (`featuresFromParquetRows`), which
// handles the three forms a geometry arrives in — WKB bytes, a GeoJSON string,
// or a GeoJSON object hyparquet already decoded from the file's `geo`
// metadata — and throws rather than reporting a loaded layer with zero
// features when it can decode none of them.
//
// The Known gap the spec names ("no size or cost hint on file sources: a 2 GB
// GeoParquet file looks the same as a 2 kB GeoJSON file until fetched") is why
// every loader here takes a feature ceiling and reports when it hit it.

import { parquetReadObjects, asyncBufferFromUrl } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { deserialize as deserializeFgb } from 'flatgeobuf/lib/mjs/geojson.js';
import { featuresFromParquetRows } from '@cng-map-remix/map-doc';

export interface FeatureCollection {
  type: 'FeatureCollection';
  features: Record<string, unknown>[];
}

export interface LoadResult {
  data: FeatureCollection;
  /** Set when the ceiling cut the result short. */
  truncated?: number;
  note?: string;
}

/** How many features this client will put in one MapLibre geojson source. */
export const FEATURE_CEILING = 50_000;

const empty = (): FeatureCollection => ({ type: 'FeatureCollection', features: [] });

export async function loadGeoJson(input: string | Blob): Promise<LoadResult> {
  const text = typeof input === 'string' ? await (await okFetch(input)).text() : await input.text();
  const parsed = JSON.parse(text) as Record<string, unknown>;
  if (parsed['type'] === 'FeatureCollection') {
    const features = Array.isArray(parsed['features']) ? (parsed['features'] as Record<string, unknown>[]) : [];
    return capped(features);
  }
  if (parsed['type'] === 'Feature') return { data: { type: 'FeatureCollection', features: [parsed] } };
  if (typeof parsed['type'] === 'string') {
    return { data: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: parsed, properties: {} }] } };
  }
  throw new Error('not a GeoJSON document (no `type`)');
}

export async function loadFlatGeobuf(input: string | Blob): Promise<LoadResult> {
  const buffer = typeof input === 'string' ? await (await okFetch(input)).arrayBuffer() : await input.arrayBuffer();
  // `deserialize` over bytes yields features one at a time rather than
  // returning a FeatureCollection, so drain whatever iterator it hands back.
  const produced = deserializeFgb(new Uint8Array(buffer)) as unknown;
  const features: Record<string, unknown>[] = [];
  if (produced && typeof produced === 'object' && Array.isArray((produced as { features?: unknown }).features)) {
    features.push(...((produced as { features: Record<string, unknown>[] }).features));
  } else if (produced && typeof (produced as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
    for await (const feature of produced as AsyncIterable<Record<string, unknown>>) {
      features.push(feature);
      if (features.length > FEATURE_CEILING) break;
    }
  } else if (produced && typeof (produced as Iterable<unknown>)[Symbol.iterator] === 'function') {
    for (const feature of produced as Iterable<Record<string, unknown>>) {
      features.push(feature);
      if (features.length > FEATURE_CEILING) break;
    }
  } else {
    throw new Error('the FlatGeobuf reader returned something this app cannot iterate');
  }
  return capped(features);
}

export async function loadGeoParquet(input: string | Blob): Promise<LoadResult> {
  const file =
    typeof input === 'string'
      ? await asyncBufferFromUrl({ url: input })
      : await (async (): Promise<unknown> => {
          const buffer = await input.arrayBuffer();
          return { byteLength: buffer.byteLength, slice: async (start: number, end?: number) => buffer.slice(start, end) };
        })();

  const rows = await parquetReadObjects({ file, compressors, rowFormat: 'object', rowEnd: FEATURE_CEILING + 1 });
  // A file with no rows at all is a genuinely empty delivery; a file whose
  // rows yield no features is a failed one, and `featuresFromParquetRows`
  // throws so the failure propagates and a failover can walk on.
  if (!rows.length) return { data: empty(), note: 'the file has no rows' };

  const { features, unreadable } = featuresFromParquetRows(rows.slice(0, FEATURE_CEILING) as Record<string, unknown>[]);
  const result = capped(features, rows.length > FEATURE_CEILING ? rows.length : undefined);
  if (unreadable) result.note = `${unreadable} rows had geometry this client could not decode.`;
  return result;
}

function capped(features: Record<string, unknown>[], total?: number): LoadResult {
  if (features.length <= FEATURE_CEILING && total === undefined) return { data: { type: 'FeatureCollection', features } };
  return {
    data: { type: 'FeatureCollection', features: features.slice(0, FEATURE_CEILING) },
    truncated: FEATURE_CEILING,
    note: `Showing the first ${FEATURE_CEILING.toLocaleString()} features; the file has more. The document has no way to say how big a file source is (a Known gap of the spec), so this client caps it.`,
  };
}

async function okFetch(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response;
}

// The WKB decoder and row conversion live in @cng-map-remix/map-doc
// (`geoparquet.ts`), where node tests can reach them.
