// Cloud-Native Map v0.1.0 — document model.
//
// A direct transcription of the Map Object tables in the spec README. Every
// optional field is optional here; nothing is defaulted at the type level,
// because the spec defines defaults as *client behaviour*, not as document
// content (a client must treat an absent `slot` as "below-labels" without
// rewriting the document it was given).

/** Anything a conforming client must pass through untouched (the unknown-fields rule). */
export type Unknown = Record<string, unknown>;

export type SourceType =
  | 'pmtiles'
  | 'tilejson'
  | 'xyz'
  | 'ogc-tiles'
  | 'cog'
  | 'geojson'
  | 'geoparquet'
  | 'flatgeobuf'
  | 'wms'
  | 'wmts'
  | 'maplibre-style';

export const SOURCE_TYPES: SourceType[] = [
  'pmtiles',
  'tilejson',
  'xyz',
  'ogc-tiles',
  'cog',
  'geojson',
  'geoparquet',
  'flatgeobuf',
  'wms',
  'wmts',
  'maplibre-style',
];

/** Source types that always deliver features/vector tiles, so a `style` applies. */
export const DATA_SOURCE_TYPES = ['geojson', 'geoparquet', 'flatgeobuf'] as const;

/** Source types that always deliver rendered imagery, so `style` MUST NOT be given. */
export const IMAGERY_SOURCE_TYPES = ['cog', 'wms', 'wmts', 'maplibre-style'] as const;

/** Source types whose data/imagery split is decided by `data_type` or `format`. */
export const DUAL_SOURCE_TYPES = ['pmtiles', 'tilejson', 'ogc-tiles', 'xyz'] as const;

export interface SourceBase {
  type: SourceType;
  href?: string;
  /**
   * Other deliveries of the same data, after the containing source in the
   * author's order of preference. An entry MUST NOT carry `alternates`.
   */
  alternates?: Source[];
  /**
   * Not in the spec. A layer whose bytes came from drag-and-drop: the spec's
   * Known gaps say such a layer "has no document representation", so this
   * client marks it and strips it on export.
   */
  local?: boolean;
  [key: string]: unknown;
}

export interface PmtilesSource extends SourceBase {
  type: 'pmtiles';
  href: string;
  data_type?: 'vector' | 'raster';
  source_layers?: string[];
}

export interface TileJsonSource extends SourceBase {
  type: 'tilejson';
  href: string;
  data_type?: 'vector' | 'raster';
}

export interface OgcTilesSource extends SourceBase {
  type: 'ogc-tiles';
  href: string;
  data_type?: 'vector' | 'raster';
  tile_matrix_set?: string;
}

export interface XyzSource extends SourceBase {
  type: 'xyz';
  href: string;
  format?: 'png' | 'jpeg' | 'webp' | 'mvt';
  min_tile_zoom?: number;
  max_tile_zoom?: number;
  bounds?: number[];
  scheme?: 'xyz' | 'tms';
  servers?: string[];
}

/** The STAC render extension's Render Object, minus `assets`. */
export interface CogSource extends SourceBase {
  type: 'cog';
  href: string;
  bidx?: number[];
  rescale?: number[][];
  nodata?: number | string;
  colormap_name?: string;
  colormap?: Unknown;
  color_formula?: string;
  expression?: string;
  resampling?: string;
}

export interface GeoJsonSource extends SourceBase {
  type: 'geojson';
  data?: Unknown;
}

export interface GeoParquetSource extends SourceBase {
  type: 'geoparquet';
  href: string;
}

export interface FlatGeobufSource extends SourceBase {
  type: 'flatgeobuf';
  href: string;
}

export interface WmsSource extends SourceBase {
  type: 'wms';
  href: string;
  layers: string[];
  styles?: string[];
  format?: string;
  transparent?: boolean;
  dimensions?: Unknown;
}

export interface WmtsSource extends SourceBase {
  type: 'wmts';
  href: string;
  layer: string;
  style?: string;
  tile_matrix_set?: string;
  dimensions?: Unknown;
}

export interface MapLibreStyleSource extends SourceBase {
  type: 'maplibre-style';
  href: string;
}

export type Source =
  | PmtilesSource
  | TileJsonSource
  | OgcTilesSource
  | XyzSource
  | CogSource
  | GeoJsonSource
  | GeoParquetSource
  | FlatGeobufSource
  | WmsSource
  | WmtsSource
  | MapLibreStyleSource;

export interface Provenance {
  href: string;
  type?: string;
  asset?: string;
}

/** A MapLibre style layer. Kept as loose JSON: the spec defers to MapLibre. */
export interface StyleLayer extends Unknown {
  id: string;
}

export interface Style {
  href?: string;
  layers?: StyleLayer[];
}

export type SymbolSpec =
  | { type: 'fill'; color: string; outline?: string }
  | { type: 'line'; color: string; width?: number; dash?: number[] }
  | { type: 'circle'; color: string; radius?: number; outline?: string }
  | { type: 'gradient'; stops: { color: string; value?: number | string }[] }
  | { type: 'image'; href: string };

export interface LegendEntry {
  label: string;
  symbol: SymbolSpec;
}

export interface Legend {
  title?: string;
  entries: LegendEntry[];
}

export interface Popup {
  attributes: string[];
  trigger?: 'click' | 'hover';
}

export type Slot = 'below-labels' | 'above-labels';

export interface Layer {
  id: string;
  title?: string;
  description?: string;
  attribution?: string;
  bbox?: number[];
  source: Source;
  provenance?: Provenance;
  style?: Style;
  opacity?: number;
  visible?: boolean;
  minzoom?: number;
  maxzoom?: number;
  slot?: Slot;
  group?: string;
  popup?: Popup;
  legend?: Legend;
  [key: string]: unknown;
}

export interface Group {
  id: string;
  title?: string;
  visibility_mode?: 'independent' | 'exclusive';
}

export interface View {
  center: [number, number];
  zoom: number;
  bearing?: number;
  pitch?: number;
}

export interface Extent {
  bbox?: number[];
  minzoom?: number;
  maxzoom?: number;
}

export interface Link {
  href: string;
  rel: string;
  type?: string;
  title?: string;
  [key: string]: unknown;
}

export interface MapDocument {
  map_version: string;
  type: 'Map';
  id?: string;
  title: string;
  description?: string;
  attribution?: string;
  license?: string;
  created?: string;
  updated?: string;
  keywords?: string[];
  /**
   * A preview image: absolute URL, document-relative URL, or `data:image/...`.
   * A data URI SHOULD stay in the tens of kilobytes.
   */
  thumbnail?: string;
  extensions?: string[];
  view?: View;
  extent?: Extent;
  projection?: string;
  basemap?: Layer;
  layers?: Layer[];
  groups?: Group[];
  legend?: Legend;
  links?: Link[];
  [key: string]: unknown;
}

export const MAP_VERSION = '0.1.0';
export const MAP_MEDIA_TYPE = 'application/json';
export const MAP_SUFFIX = '.map.json';
