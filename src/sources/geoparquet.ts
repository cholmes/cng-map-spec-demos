import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import GeoJSON from 'ol/format/GeoJSON.js';
import { get as getOlProjection } from 'ol/proj.js';
import { parquetMetadataAsync, parquetReadObjects, asyncBufferFromUrl } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import type { GeoparquetSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';
import { warn } from './common.js';

interface GeoMetadata {
  primary_column?: string;
  columns?: Record<string, { crs?: { id?: { authority: string; code: number | string } } }>;
}

/**
 * `geoparquet` source: best-effort, read entirely client-side via
 * `hyparquet` and converted to an in-memory `ol/source/Vector`.
 *
 * `hyparquet`'s `parquetMetadataAsync` (with its default `geoparquet: true`
 * option) already recognizes GeoParquet's `geo` file metadata and tags the
 * WKB geometry column(s) with a `GEOMETRY`/`GEOGRAPHY` logical type; its
 * row reader then decodes that column straight to GeoJSON geometry objects
 * (see `hyparquet/src/wkb.js`), so no separate WKB parsing step is needed
 * here — we only need the `geo` metadata's `primary_column` name (default
 * `"geometry"`, the GeoParquet spec's own default) and `crs` (default
 * `EPSG:4326`, mandatory per the GeoParquet spec when the field is absent)
 * to build GeoJSON Features from the read rows.
 *
 * This reads the *whole* file (`hyparquet-compressors` adds gzip/zstd/
 * brotli support beyond the snappy codec `hyparquet` handles natively) —
 * there is no bbox-scoped partial read here (unlike `flatgeobuf`'s R-tree
 * loader), which is the honest "best effort" the task scope asked for; a
 * row-group/bbox-aware loader using GeoParquet's `bbox` covering column
 * and/or Parquet column statistics would be the natural follow-up.
 */
export async function buildGeoparquetSource(source: GeoparquetSource, ctx: SourceBuildContext): Promise<SourceBuildResult> {
  const warnings: string[] = [];
  const file = await asyncBufferFromUrl({ url: source.href });
  const metadata = await parquetMetadataAsync(file);

  const geoKv = metadata.key_value_metadata?.find((kv) => kv.key === 'geo');
  let geo: GeoMetadata | undefined;
  try {
    geo = geoKv?.value ? (JSON.parse(geoKv.value) as GeoMetadata) : undefined;
  } catch {
    warn(warnings, `geoparquet: could not parse "geo" key-value metadata as JSON; assuming defaults.`);
  }

  const primaryColumn = geo?.primary_column ?? 'geometry';
  const crsId = geo?.columns?.[primaryColumn]?.crs?.id;
  let dataProjection = crsId ? `${crsId.authority}:${crsId.code}` : 'EPSG:4326';
  // GeoParquet 1.0+ defaults to a PROJJSON CRS whose `id` is typically
  // `{authority: "OGC", code: "CRS84"}` (lon/lat WGS 84, the de facto
  // GeoJSON ordering) rather than the legacy `EPSG:4326` code OL's proj
  // registry knows out of the box. `ol/proj`'s `get()` silently returns
  // `null` for an unregistered code, and `ol/format/GeoJSON` then treats a
  // falsy `dataProjection` as "no transform needed" — so an unrecognized
  // code here doesn't throw, it just **silently skips reprojection**,
  // leaving every feature's coordinates in raw lon/lat degrees while OL
  // renders them as if they were already in the map's projection (EPSG:3857
  // meters), which places the whole dataset within a few hundred map units
  // of the origin — invisible at any normal zoom. We hit exactly this with
  // this spec's own canonical `example.parquet` fixture. Falling back to
  // `EPSG:4326` for any code OL can't resolve is safe here since every
  // code in practical use for geographic (degrees, lon/lat-ordered) data —
  // `OGC:CRS84`, `EPSG:4326`, `EPSG:4258`, etc. — matches the coordinate
  // ordering OL's `EPSG:4326` already assumes.
  if (!getOlProjection(dataProjection)) {
    warn(warnings, `geoparquet: unrecognized CRS code "${dataProjection}" in "geo" metadata; treating data as EPSG:4326 (lon/lat).`);
    dataProjection = 'EPSG:4326';
  }

  const rows = (await parquetReadObjects({ file, metadata, compressors })) as Record<string, unknown>[];

  const geojsonFeatures: GeoJSON.Feature[] = [];
  for (const row of rows) {
    const { [primaryColumn]: geometry, ...properties } = row;
    if (!geometry) continue;
    geojsonFeatures.push({ type: 'Feature', geometry: geometry as GeoJSON.Geometry, properties: properties as GeoJSON.GeoJsonProperties });
  }

  if (geojsonFeatures.length === 0) {
    warn(warnings, `geoparquet: no features with a "${primaryColumn}" geometry were found (layer will render empty).`);
  }

  const format = new GeoJSON();
  const features = format.readFeatures(
    { type: 'FeatureCollection', features: geojsonFeatures },
    { dataProjection, featureProjection: ctx.projection },
  );

  const layer = new VectorLayer({ source: new VectorSource({ features }) });
  return { layer, isData: true, warnings };
}
