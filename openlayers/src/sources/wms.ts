import TileLayer from 'ol/layer/Tile.js';
import TileWMS from 'ol/source/TileWMS.js';
import type { WmsSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';

/**
 * `wms` source -> `ol/source/TileWMS`. This is one of the formats where OL
 * is the natural client: MapLibre-based clients have no native WMS source
 * and have to proxy it, while OL speaks WMS 1.1/1.3 directly, including
 * per-request `STYLES` selection.
 */
export function buildWmsSource(source: WmsSource, ctx: SourceBuildContext): SourceBuildResult {
  const warnings: string[] = [];
  const params: Record<string, unknown> = {
    LAYERS: source.layers.join(','),
  };
  if (source.styles?.length) params.STYLES = source.styles.join(',');
  if (source.format) params.FORMAT = source.format;
  if (source.transparent !== undefined) params.TRANSPARENT = source.transparent;
  if (source.dimensions) {
    for (const [key, value] of Object.entries(source.dimensions)) {
      // Best effort: WMS dimension parameters are conventionally uppercase
      // (e.g. TIME, ELEVATION); publishers may need DIM_<name> for custom
      // dimensions depending on the server, which this does not attempt.
      params[key.toUpperCase()] = value;
    }
  }

  const wmsSource = new TileWMS({
    url: source.href,
    params,
    projection: ctx.projection,
    crossOrigin: 'anonymous',
  });
  const layer = new TileLayer({ source: wmsSource });
  return { layer, isData: false, warnings };
}
