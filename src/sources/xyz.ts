import TileLayer from 'ol/layer/Tile.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import XYZ from 'ol/source/XYZ.js';
import VectorTileSource from 'ol/source/VectorTile.js';
import MVT from 'ol/format/MVT.js';
import { transformExtent } from 'ol/proj.js';
import type { XyzSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';

/**
 * `xyz` source. Raster formats (png/jpeg/webp, default) become an
 * `ol/source/XYZ` under `ol/layer/Tile`; `format: "mvt"` becomes an
 * `ol/source/VectorTile` with the `MVT` format under `ol/layer/VectorTile`
 * (a `data` source, so `style` applies).
 *
 * `min_tile_zoom`/`max_tile_zoom` map straight to OL's `minZoom`/`maxZoom`
 * tile-grid options. Above `max_tile_zoom` OL overzooms automatically — the
 * tile renderer reuses and crops the coarsest available tile when no finer
 * resolution level exists in the tile grid, which is exactly the spec's
 * "clients overzoom above max_tile_zoom" requirement, for free.
 *
 * `scheme: "tms"` is handled by rewriting `{y}` to OL's built-in `{-y}`
 * template token. `servers` (the `{s}` subdomain list) becomes OL's `urls`
 * array, one per server, which OL load-balances across automatically.
 */
export function buildXyzSource(source: XyzSource, ctx: SourceBuildContext): SourceBuildResult {
  const warnings: string[] = [];
  let template = source.href;
  if (source.scheme === 'tms') {
    template = template.replace('{y}', '{-y}');
  }

  const urls = source.servers?.length ? source.servers.map((s) => template.replace('{s}', s)) : undefined;
  const url = urls ? undefined : template.replace('{s}', '');

  let extent: [number, number, number, number] | undefined;
  if (source.bounds) {
    extent = transformExtent(source.bounds, 'EPSG:4326', ctx.projection) as [number, number, number, number];
  }

  if (source.format === 'mvt') {
    const vtSource = new VectorTileSource({
      url,
      urls,
      format: new MVT(),
      minZoom: source.min_tile_zoom,
      maxZoom: source.max_tile_zoom,
    });
    const layer = new VectorTileLayer({ source: vtSource, declutter: true });
    if (extent) layer.setExtent(extent);
    return { layer, isData: true, warnings };
  }

  const rasterSource = new XYZ({
    url,
    urls,
    crossOrigin: 'anonymous',
    minZoom: source.min_tile_zoom,
    maxZoom: source.max_tile_zoom,
  });
  const layer = new TileLayer({ source: rasterSource });
  if (extent) layer.setExtent(extent);
  return { layer, isData: false, warnings };
}
