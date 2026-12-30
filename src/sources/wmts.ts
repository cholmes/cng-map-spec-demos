import TileLayer from 'ol/layer/Tile.js';
import WMTS, { optionsFromCapabilities } from 'ol/source/WMTS.js';
import WMTSCapabilities from 'ol/format/WMTSCapabilities.js';
import type { WmtsSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';
import { warn } from './common.js';

/**
 * `wmts` source -> `ol/source/WMTS`, built from the service's
 * GetCapabilities document (OL has no RESTful-only constructor that infers
 * a tile matrix set without it, so we always fetch capabilities — appending
 * `?SERVICE=WMTS&REQUEST=GetCapabilities` when `href` doesn't already look
 * like a capabilities request). `tile_matrix_set` picks the matrix set when
 * the layer advertises more than one; `style` selects the WMTS "style" (a
 * server-side named rendering, unrelated to this spec's MapLibre `style`
 * object, which the spec forbids here).
 */
export async function buildWmtsSource(source: WmtsSource, ctx: SourceBuildContext): Promise<SourceBuildResult> {
  const warnings: string[] = [];
  const capsUrl = /request=getcapabilities/i.test(source.href)
    ? source.href
    : `${source.href}${source.href.includes('?') ? '&' : '?'}SERVICE=WMTS&REQUEST=GetCapabilities`;

  const res = await fetch(capsUrl);
  if (!res.ok) {
    throw new Error(`wmts: could not fetch GetCapabilities at ${capsUrl} (${res.status})`);
  }
  const text = await res.text();
  const capabilities = new WMTSCapabilities().read(text);

  const options = optionsFromCapabilities(capabilities, {
    layer: source.layer,
    matrixSet: source.tile_matrix_set,
    style: source.style,
    projection: ctx.projection,
  });
  if (!options) {
    throw new Error(`wmts: layer "${source.layer}" not found in capabilities at ${capsUrl}`);
  }
  if (source.dimensions) {
    warn(warnings, `wmts layer: "dimensions" is not applied (OL WMTS dimension support requires per-request DIMENSIONS params not wired up here).`);
  }

  const wmtsSource = new WMTS({ ...options, crossOrigin: 'anonymous' });
  const layer = new TileLayer({ source: wmtsSource });
  return { layer, isData: false, warnings };
}
