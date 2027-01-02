import TileLayer from 'ol/layer/Tile.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import XYZ from 'ol/source/XYZ.js';
import VectorTileSource from 'ol/source/VectorTile.js';
import MVT from 'ol/format/MVT.js';
import { transformExtent } from 'ol/proj.js';
import type { TilejsonSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';

interface TileJsonDoc {
  tiles: string[];
  minzoom?: number;
  maxzoom?: number;
  bounds?: [number, number, number, number];
  vector_layers?: { id: string }[];
  scheme?: string;
  attribution?: string;
  tileSize?: number;
}

/**
 * `tilejson` source. The document is fetched **once, here**, and both the
 * raster and vector paths are built from the parsed result: raster becomes
 * an `ol/source/XYZ` on the document's `tiles` templates, vector (the
 * document's own `vector_layers`, else a declared `data_type: "vector"`)
 * an `ol/source/VectorTile` + `MVT` — `vector_layers` ids become the known
 * `source_layers` for style binding.
 *
 * The raster path deliberately does *not* use `ol/source/TileJSON`, which
 * takes the URL and fetches the document a second time: the duplicate
 * request doubles the load on rate-limited tile hosts, and if it fails
 * (one transient 429 is enough) the source sticks in its error state with
 * no retry and no report — the layer is permanently, silently blank. That
 * was the "Italy orthophotos shows no imagery" failure. Building the XYZ
 * source from the document already in hand makes the layer ready the
 * moment it exists, with no second fetch to lose a race or a rate limit.
 */
export async function buildTilejsonSource(source: TilejsonSource, ctx: SourceBuildContext): Promise<SourceBuildResult> {
  const warnings: string[] = [];
  const res = await fetch(source.href);
  if (!res.ok) throw new Error(`tilejson: could not fetch ${source.href} (${res.status})`);
  const doc = (await res.json()) as TileJsonDoc;

  // Precedence: "the archive's or document's own header wins at runtime —
  // ... a TileJSON's `vector_layers`". `vector_layers` present is the
  // service saying "these are vector tiles", so it beats the declaration;
  // its absence proves nothing, so there the declaration stands.
  const reportedType = doc.vector_layers ? 'vector' : undefined;
  if (reportedType && source.data_type && source.data_type !== reportedType) {
    warnings.push(
      `tilejson: approximated — the document declares data_type "${source.data_type}" but the TileJSON at ${source.href} advertises vector_layers; the service's own metadata wins, so it is rendered as "${reportedType}" and the document is wrong.`,
    );
  }
  const dataType = reportedType ?? source.data_type ?? 'raster';
  const extent = doc.bounds ? (transformExtent(doc.bounds, 'EPSG:4326', ctx.projection) as [number, number, number, number]) : undefined;

  if (!doc.tiles?.length) throw new Error(`tilejson: the document at ${source.href} has no "tiles" templates`);
  // TileJSON `scheme: "tms"` flips the y axis; OL spells that `{-y}`.
  const urls = doc.scheme === 'tms' ? doc.tiles.map((t) => t.replace('{y}', '{-y}')) : doc.tiles;

  if (dataType === 'vector') {
    const vtSource = new VectorTileSource({
      urls,
      format: new MVT(),
      minZoom: doc.minzoom,
      maxZoom: doc.maxzoom,
    });
    const layer = new VectorTileLayer({ source: vtSource, declutter: true });
    if (extent) layer.setExtent(extent);
    return { layer, isData: true, sourceLayers: doc.vector_layers?.map((l) => l.id), warnings };
  }

  const layer = new TileLayer({
    source: new XYZ({
      urls,
      crossOrigin: 'anonymous',
      minZoom: doc.minzoom,
      maxZoom: doc.maxzoom,
      tileSize: doc.tileSize ?? 256,
      attributions: doc.attribution || undefined,
    }),
  });
  if (extent) layer.setExtent(extent);
  return { layer, isData: false, warnings };
}
