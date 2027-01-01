import type BaseLayer from 'ol/layer/Base.js';

export interface SourceBuildContext {
  /** Base URL for resolving this layer's relative `source.href`. */
  baseUrl?: string;
  /** The map's display projection, e.g. "EPSG:3857". */
  projection: string;
  /**
   * Hostnames whose `tilejson`/`xyz` deliveries this client prefers over
   * every other delivery of the same source, canonical included (exact
   * hostname or any subdomain). Defaults to `FAST_TILE_HOSTS`. This is a
   * client preference, not a spec rule; the spec ranks deliveries by walk
   * order alone.
   */
  fastTileHosts?: readonly string[];
}

export interface SourceBuildResult {
  layer: BaseLayer;
  /**
   * True if the source delivers vector "data" (the spec's `style` field
   * applies); false for imagery sources (raster tiles, WMS/WMTS, COG,
   * maplibre-style) where `style` MUST NOT be given.
   */
  isData: boolean;
  /**
   * Known source-layer names to restrict style binding to (vector tile
   * sources only), from the source's `source_layers` field or, for
   * `tilejson`, the TileJSON `vector_layers` ids. `undefined` means
   * "unknown/unrestricted" — bind every style layer whose `source-layer`
   * is not contradicted.
   */
  sourceLayers?: string[];
  warnings: string[];
}

/**
 * A build failure that knows which of the spec's status words describes
 * it: `skipped` ("not drawn and not attempted — an unsupported source
 * type, a CRS the client cannot reproject, a tiled source with no style
 * and no `source_layers`") versus `failed` ("attempted and did not load —
 * 404, CORS, a corrupt archive"). The spec keeps them apart because "one
 * is a fact about the client and the other a fact about the server", so
 * the two cannot be collapsed into one warning string on the way out.
 */
export class SourceBuildError extends Error {
  readonly cngStatus: 'skipped' | 'failed';
  constructor(message: string, status: 'skipped' | 'failed' = 'failed') {
    super(message);
    this.name = 'SourceBuildError';
    this.cngStatus = status;
  }
}

/** Read the status a thrown build error carries, defaulting to `failed`. */
export function statusOfError(err: unknown): 'skipped' | 'failed' {
  const status = (err as { cngStatus?: unknown })?.cngStatus;
  return status === 'skipped' ? 'skipped' : 'failed';
}

export function warn(warnings: string[], message: string): void {
  warnings.push(message);
  // eslint-disable-next-line no-console
  console.warn(`[cng-map-openlayers] ${message}`);
}
