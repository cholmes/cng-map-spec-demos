// GeoParquet rows into GeoJSON features.
//
// The parquet reader itself (hyparquet) lives in the app; what lives here is
// everything after it: finding the geometry column, decoding each row's
// geometry, and deciding what an empty result MEANS. That last one is the
// point. A geometry can arrive three ways — WKB bytes, a GeoJSON string, or a
// GeoJSON object the reader has already decoded (hyparquet reads the file's
// `geo` metadata and hands WKB columns back decoded) — and a decoder that
// recognizes only some of them used to drop EVERY row of a perfectly good
// file into its "unreadable" count and report the layer loaded with zero
// features. A file whose rows were fetched but whose geometry could not be
// decoded at all is a failed delivery, not an empty one, and the error must
// propagate so a failover can walk on; only a file that genuinely has no rows
// is an empty success.

export interface ParquetFeaturesResult {
  features: Record<string, unknown>[];
  /** Rows whose geometry could not be decoded — always fewer than all of them. */
  unreadable: number;
  /** The column the geometry was read from. */
  geometryColumn: string;
}

const GEOMETRY_COLUMNS = ['geometry', 'geom', 'wkb_geometry', 'the_geom'];

const isBinary = (value: unknown): boolean => value instanceof Uint8Array || value instanceof ArrayBuffer;

/** A value that is already a GeoJSON geometry — a reader that knows the file's `geo` metadata decodes WKB itself. */
const isGeometryObject = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  !isBinary(value) &&
  !Array.isArray(value) &&
  typeof (value as { type?: unknown }).type === 'string' &&
  ('coordinates' in value || 'geometries' in value);

/** One row's geometry value as GeoJSON, whichever of the three forms it arrived in. */
export function decodeRowGeometry(raw: unknown): unknown {
  if (typeof raw === 'string') return JSON.parse(raw);
  if (isGeometryObject(raw)) return raw;
  return wkbToGeoJson(toBytes(raw));
}

/**
 * Rows (already capped by the caller) into features.
 *
 * Throws when no geometry column can be found, and when there ARE rows but
 * not one of them yielded a geometry: both mean the delivery did not deliver,
 * and a zero-feature layer reported as loaded would hide that. An empty
 * `rows` is the caller's "genuinely no rows" case and comes back empty.
 */
export function featuresFromParquetRows(rows: Record<string, unknown>[]): ParquetFeaturesResult {
  if (!rows.length) return { features: [], unreadable: 0, geometryColumn: '' };
  const first = rows[0] as Record<string, unknown>;
  const geometryColumn =
    GEOMETRY_COLUMNS.find((name) => name in first) ?? Object.keys(first).find((key) => isBinary(first[key]) || isGeometryObject(first[key]));
  if (!geometryColumn) throw new Error(`no geometry column found (columns: ${Object.keys(first).join(', ')})`);

  const features: Record<string, unknown>[] = [];
  let unreadable = 0;
  for (const row of rows) {
    const record = row as Record<string, unknown>;
    let geometry: unknown;
    try {
      geometry = decodeRowGeometry(record[geometryColumn]);
    } catch {
      unreadable += 1;
      continue;
    }
    const { [geometryColumn]: _drop, ...properties } = record;
    features.push({ type: 'Feature', geometry, properties: plain(properties) });
  }
  if (!features.length) {
    throw new Error(`none of the file's ${rows.length} rows carry geometry this client can decode (column “${geometryColumn}”)`);
  }
  return { features, unreadable, geometryColumn };
}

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
