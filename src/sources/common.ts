import type BaseLayer from 'ol/layer/Base.js';

export interface SourceBuildContext {
  /** Base URL for resolving this layer's relative `source.href`. */
  baseUrl?: string;
  /** The map's display projection, e.g. "EPSG:3857". */
  projection: string;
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

export function warn(warnings: string[], message: string): void {
  warnings.push(message);
  // eslint-disable-next-line no-console
  console.warn(`[cng-map-openlayers] ${message}`);
}
