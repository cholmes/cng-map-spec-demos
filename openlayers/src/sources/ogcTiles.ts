import TileLayer from 'ol/layer/Tile.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import OGCMapTile from 'ol/source/OGCMapTile.js';
import OGCVectorTile from 'ol/source/OGCVectorTile.js';
import MVT from 'ol/format/MVT.js';
import type { OgcTilesSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';

/**
 * `ogc-tiles` source: the spec's `href` is "the tileset resource" (the OGC
 * API - Tiles JSON describing one tile matrix set for one collection/
 * dataset), and OL's `OGCMapTile`/`OGCVectorTile` sources take exactly that
 * URL as their single `url` option — they fetch that JSON, find the
 * matching tile URL template themselves, and self-configure tile grid,
 * extent and (for vector) media type. This is a clean, close fit: this
 * spec's source model (one resolved URL, no capabilities dance) is
 * basically what these OL sources already assume. `tile_matrix_set` is
 * largely redundant with the href itself already naming one matrix set's
 * tileset resource; we don't need it to build the source.
 */
export function buildOgcTilesSource(source: OgcTilesSource): SourceBuildResult {
  const warnings: string[] = [];
  const dataType = source.data_type ?? 'vector';

  if (dataType === 'raster') {
    const ogcSource = new OGCMapTile({ url: source.href, crossOrigin: 'anonymous' });
    const layer = new TileLayer({ source: ogcSource });
    return { layer, isData: false, warnings };
  }

  const ogcSource = new OGCVectorTile({ url: source.href, format: new MVT() });
  const layer = new VectorTileLayer({ source: ogcSource, declutter: true });
  return { layer, isData: true, warnings };
}
