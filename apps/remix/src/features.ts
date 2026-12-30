// Reading the spec's file sources into GeoJSON a MapLibre source can hold.
//
// `geojson` is a fetch. `flatgeobuf` is the `flatgeobuf` package. `geoparquet`
// is hyparquet plus a WKB decoder written here: @cngeo/spec exports
// `wkbToGeoJson`, but it handles Polygon and MultiPolygon only (its header says
// so — it was written for geoBoundaries), and real GeoParquet is mostly points.
//
// The Known gap the spec names ("no size or cost hint on file sources: a 2 GB
// GeoParquet file looks the same as a 2 kB GeoJSON file until fetched") is why
// every loader here takes a feature ceiling and reports when it hit it.

import { parquetReadObjects, asyncBufferFromUrl } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { deserialize as deserializeFgb } from 'flatgeobuf/lib/mjs/geojson.js';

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
  if (!rows.length) return { data: empty(), note: 'the file has no rows' };

  const first = rows[0] as Record<string, unknown>;
  const geometryColumn = ['geometry', 'geom', 'wkb_geometry', 'the_geom'].find((name) => name in first) ?? Object.keys(first).find((key) => isBinary(first[key]));
  if (!geometryColumn) throw new Error(`no geometry column found (columns: ${Object.keys(first).join(', ')})`);

  const features: Record<string, unknown>[] = [];
  let unreadable = 0;
  for (const row of rows.slice(0, FEATURE_CEILING)) {
    const record = row as Record<string, unknown>;
    const raw = record[geometryColumn];
    let geometry: unknown;
    try {
      geometry = typeof raw === 'string' ? JSON.parse(raw) : wkbToGeoJson(toBytes(raw));
    } catch {
      unreadable += 1;
      continue;
    }
    const { [geometryColumn]: _drop, ...properties } = record;
    features.push({ type: 'Feature', geometry, properties: plain(properties) });
  }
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

const isBinary = (value: unknown): boolean => value instanceof Uint8Array || value instanceof ArrayBuffer;

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  throw new Error('geometry column is not binary');
}

/** Parquet values that JSON.stringify would choke on (BigInt, Date, bytes). */
function plain(properties: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value === 'bigint') out[key] = Number(value);
    else if (value instanceof Date) out[key] = value.toISOString();
    else if (value instanceof Uint8Array || value instanceof ArrayBuffer) continue;
    else out[key] = value;
  }
  return out;
}

// --- WKB -----------------------------------------------------------------

const GEOMETRY_NAMES: Record<number, string> = {
  1: 'Point',
  2: 'LineString',
  3: 'Polygon',
  4: 'MultiPoint',
  5: 'MultiLineString',
  6: 'MultiPolygon',
  7: 'GeometryCollection',
};

/** A full 2D/3D WKB and EWKB decoder, for all seven geometry types. */
export function wkbToGeoJson(bytes: Uint8Array): Record<string, unknown> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cursor = { at: 0 };
  return readGeometry(view, cursor);
}

function readGeometry(view: DataView, cursor: { at: number }): Record<string, unknown> {
  const little = view.getUint8(cursor.at) === 1;
  cursor.at += 1;
  const raw = view.getUint32(cursor.at, little);
  cursor.at += 4;
  // ISO WKB puts dimensionality in the thousands; EWKB uses high bit flags.
  const hasZ = raw >= 1000 || (raw & 0x80000000) !== 0;
  const hasM = (raw >= 2000 && raw < 3000) || raw >= 3000 || (raw & 0x40000000) !== 0;
  const hasSrid = (raw & 0x20000000) !== 0;
  if (hasSrid) cursor.at += 4;
  const type = (raw & 0x0fffffff) % 1000;
  const dims = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0);

  const point = (): number[] => {
    const out: number[] = [];
    for (let i = 0; i < dims; i++) {
      out.push(view.getFloat64(cursor.at, little));
      cursor.at += 8;
    }
    // GeoJSON carries x, y and optionally z; m has no place.
    return hasZ ? out.slice(0, 3) : out.slice(0, 2);
  };
  const count = (): number => {
    const n = view.getUint32(cursor.at, little);
    cursor.at += 4;
    return n;
  };
  const ring = (): number[][] => {
    const n = count();
    const out: number[][] = [];
    for (let i = 0; i < n; i++) out.push(point());
    return out;
  };

  switch (type) {
    case 1:
      return { type: 'Point', coordinates: point() };
    case 2:
      return { type: 'LineString', coordinates: ring() };
    case 3: {
      const n = count();
      const rings: number[][][] = [];
      for (let i = 0; i < n; i++) rings.push(ring());
      return { type: 'Polygon', coordinates: rings };
    }
    case 4:
    case 5:
    case 6: {
      const n = count();
      const parts: unknown[] = [];
      for (let i = 0; i < n; i++) parts.push((readGeometry(view, cursor) as { coordinates: unknown }).coordinates);
      return { type: GEOMETRY_NAMES[type] as string, coordinates: parts };
    }
    case 7: {
      const n = count();
      const geometries: unknown[] = [];
      for (let i = 0; i < n; i++) geometries.push(readGeometry(view, cursor));
      return { type: 'GeometryCollection', geometries };
    }
    default:
      throw new Error(`unsupported WKB geometry type ${type}`);
  }
}
