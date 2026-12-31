import WebGLTileLayer from 'ol/layer/WebGLTile.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import { PMTilesRasterSource, PMTilesVectorSource } from 'ol-pmtiles';
import { PMTiles, TileType } from 'pmtiles';
import type { PmtilesSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';
import { warn } from './common.js';

/**
 * `pmtiles` source -> `ol-pmtiles`' `PMTilesVectorSource` (a
 * `VectorTileSource`, under `ol/layer/VectorTile`) for vector archives, or
 * `PMTilesRasterSource` (a `DataTileSource`, under `ol/layer/WebGLTile`)
 * for raster ones.
 *
 * We always read the PMTiles header first (one small HTTP range request),
 * even when `data_type` is given: it tells us the archive's actual
 * `tileType` for free, and per the spec's `data_type` **Precedence** rule
 * — "`data_type` is a declaration, not the truth. The archive's or
 * document's own header wins at runtime — a PMTiles `tile_type` ... A
 * mismatch between the two is a warning, not an error: the client renders
 * what the data actually is, and says the document is wrong" — the header
 * is what we render from, with the mismatch surfaced as a warning. And,
 * because most OL tile sources are lazy (building one never touches the
 * network — failures only surface per-tile, later, with nothing for us to
 * catch), it is the only place a *build-time* failure for an unreachable
 * archive is available to throw from. That in turn is what lets this
 * source type participate honestly in the spec's `alternates` fallback
 * walk (see `sources/index.ts`): without an eager check here, a dead
 * PMTiles URL would "succeed" at build time and only fail silently,
 * tile by tile, once rendering starts — alternates would never get a
 * chance to run.
 */
export async function buildPmtilesSource(source: PmtilesSource): Promise<SourceBuildResult> {
  const warnings: string[] = [];
  let header;
  try {
    header = await new PMTiles(source.href).getHeader();
  } catch (err) {
    throw new Error(`pmtiles: could not read header at ${source.href}: ${(err as Error).message}`);
  }
  const headerType = header.tileType === TileType.Mvt ? 'vector' : 'raster';
  if (source.data_type && source.data_type !== headerType) {
    warn(
      warnings,
      `pmtiles: approximated — the document declares data_type "${source.data_type}" but the archive's header says its tiles are "${headerType}"; the header wins, so the archive is rendered as "${headerType}" and the document is wrong.`,
    );
  }
  const dataType = headerType;

  if (dataType === 'raster') {
    const layer = new WebGLTileLayer({
      source: new PMTilesRasterSource({ url: source.href }),
    });
    return { layer, isData: false, warnings };
  }

  const layer = new VectorTileLayer({
    source: new PMTilesVectorSource({ url: source.href }),
    declutter: true,
  });
  return { layer, isData: true, sourceLayers: source.source_layers, warnings };
}
