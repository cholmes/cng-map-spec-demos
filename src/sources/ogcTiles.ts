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
 *
 * Per the `data_type` **Precedence** rule the service's own answer wins
 * over the declaration — "an OGC tileset's media type" — so we read the
 * tileset resource's `dataType` (`"vector"` or `"map"`, OGC API — Tiles'
 * own spelling) first and warn on a mismatch. OL fetches the same JSON
 * again for itself; one extra conditional GET is the price of not
 * decoding vector tiles as pictures (or the reverse), which "typically
 * draws nothing, silently". If that read fails we fall back to the
 * declaration rather than failing the layer — OL's own fetch will report
 * a genuinely broken tileset.
 */
export async function buildOgcTilesSource(source: OgcTilesSource): Promise<SourceBuildResult> {
  const warnings: string[] = [];
  let reportedType: 'vector' | 'raster' | undefined;
  try {
    const res = await fetch(source.href);
    if (res.ok) {
      const tileset = (await res.json()) as { dataType?: string };
      if (tileset.dataType === 'vector') reportedType = 'vector';
      else if (tileset.dataType === 'map') reportedType = 'raster';
    }
  } catch {
    // Unreadable tileset metadata: fall through to the declaration.
  }
  if (reportedType && source.data_type && source.data_type !== reportedType) {
    warnings.push(
      `ogc-tiles: approximated — the document declares data_type "${source.data_type}" but the tileset at ${source.href} reports dataType "${reportedType === 'vector' ? 'vector' : 'map'}"; the service's own metadata wins, so it is rendered as "${reportedType}" and the document is wrong.`,
    );
  }
  const dataType = reportedType ?? source.data_type ?? 'vector';

  if (dataType === 'raster') {
    const ogcSource = new OGCMapTile({ url: source.href, crossOrigin: 'anonymous' });
    const layer = new TileLayer({ source: ogcSource });
    return { layer, isData: false, warnings };
  }

  const ogcSource = new OGCVectorTile({ url: source.href, format: new MVT() });
  const layer = new VectorTileLayer({ source: ogcSource, declutter: true });
  return { layer, isData: true, warnings };
}
