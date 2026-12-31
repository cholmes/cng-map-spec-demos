import TileLayer from 'ol/layer/Tile.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import TileJSON from 'ol/source/TileJSON.js';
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
}

/**
 * `tilejson` source. Raster TileJSON uses `ol/source/TileJSON`, which
 * fetches and parses the document itself. There is no vector equivalent in
 * OL core, so for vector TileJSON (the document's own `vector_layers`,
 * else a declared `data_type: "vector"`) we fetch the document
 * ourselves and build an `ol/source/VectorTile` + `MVT` from its `tiles`
 * template — `vector_layers` ids become the known `source_layers` for
 * style binding.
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

  if (dataType === 'vector') {
    const vtSource = new VectorTileSource({
      urls: doc.tiles,
      format: new MVT(),
      minZoom: doc.minzoom,
      maxZoom: doc.maxzoom,
    });
    const layer = new VectorTileLayer({ source: vtSource, declutter: true });
    if (extent) layer.setExtent(extent);
    return { layer, isData: true, sourceLayers: doc.vector_layers?.map((l) => l.id), warnings };
  }

  const layer = new TileLayer({
    source: new TileJSON({ url: source.href, crossOrigin: 'anonymous' }),
  });
  if (extent) layer.setExtent(extent);
  return { layer, isData: false, warnings };
}
