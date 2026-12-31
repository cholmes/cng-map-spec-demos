/**
 * TypeScript types for the Cloud-Native Map specification, v0.1.0.
 *
 * Field-for-field with cng-map-spec/README.md and json-schema/schema.json.
 * Unknown fields are permitted everywhere (the spec's unknown-fields rule),
 * which is why every object carries an index signature.
 */

export type Bbox =
  | [number, number, number, number]
  | [number, number, number, number, number, number];

/**
 * The opening camera: either `bbox`, or `center` **and** `zoom`.
 *
 * `bbox` wins when both are present ("a document carrying both is one an
 * editor re-saved, and the box is the authored intent"), and `bearing`/`pitch`
 * apply to either form — so `center`/`zoom` are optional here.
 */
export interface View {
  /** The opening view as a bounding box in WGS 84, 4 numbers. Clients fit it. */
  bbox?: Bbox;
  center?: [number, number];
  zoom?: number;
  bearing?: number;
  pitch?: number;
}

/** A View with the camera resolved: what `defaultView` hands the renderer. */
export interface ResolvedView {
  center: [number, number];
  zoom: number;
  bearing?: number;
  pitch?: number;
}

export interface Extent {
  bbox?: Bbox;
  /** `[min, max]`, both inclusive — the zooms the reader can reach. */
  zoom_range?: [number, number];
  /** Legacy 0.1.0 spelling of `zoom_range[0]`. Read, never written. */
  minzoom?: number;
  /** Legacy 0.1.0 spelling of `zoom_range[1]` (inclusive). Read, never written. */
  maxzoom?: number;
}

export type SourceType =
  | 'pmtiles'
  | 'tilejson'
  | 'xyz'
  | 'cog'
  | 'geojson'
  | 'geoparquet'
  | 'flatgeobuf'
  | 'ogc-tiles'
  | 'wms'
  | 'wmts'
  | 'maplibre-style'
  | 'local';

/** Why an alternate delivery exists. The containing source is `primary`. */
export type SourcePurpose = 'primary' | 'faster' | 'fallback' | 'lower-fidelity' | 'rendered';

/** What the source needs in order to be fetched — never the secret itself. */
export interface SourceAuth {
  scheme: 'none' | 'query-param' | 'header' | 'referrer-restricted' | 'oauth';
  name?: string;
  [k: string]: unknown;
}

export interface SourceBase {
  type: SourceType;
  href?: string;
  /** The CRS the source's own data is in (what we read, not what we display). */
  crs?: string;
  auth?: SourceAuth;
  purpose?: SourcePurpose;
  /**
   * Other deliveries of the same data, in the author's order of preference
   * after the containing source. Entries MUST NOT carry `alternates`.
   */
  alternates?: Source[];
  [k: string]: unknown;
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

export interface XyzSource extends SourceBase {
  type: 'xyz';
  href: string;
  format?: 'png' | 'jpeg' | 'webp' | 'mvt';
  /** Inclusive. */
  min_tile_zoom?: number;
  /** Inclusive; clients overzoom above it. */
  max_tile_zoom?: number;
  bounds?: [number, number, number, number];
  scheme?: 'xyz' | 'tms';
  servers?: string[];
}

/** STAC render-extension parameters, minus `assets`. */
export interface CogSource extends SourceBase {
  type: 'cog';
  href: string;
  bidx?: number[];
  rescale?: Array<[number, number]>;
  nodata?: number | string;
  colormap_name?: string;
  colormap?: Record<string, [number, number, number] | [number, number, number, number]>;
  color_formula?: string;
  expression?: string;
  resampling?: string;
}

export interface GeoJsonSource extends SourceBase {
  type: 'geojson';
  data?: unknown;
}

export interface GeoParquetSource extends SourceBase {
  type: 'geoparquet';
  href: string;
}

export interface FlatGeobufSource extends SourceBase {
  type: 'flatgeobuf';
  href: string;
}

export interface OgcTilesSource extends SourceBase {
  type: 'ogc-tiles';
  href: string;
  data_type?: 'vector' | 'raster';
  tile_matrix_set?: string;
}

export interface WmsSource extends SourceBase {
  type: 'wms';
  href: string;
  layers: string[];
  styles?: string[];
  format?: string;
  transparent?: boolean;
  dimensions?: Record<string, string>;
}

export interface WmtsSource extends SourceBase {
  type: 'wmts';
  /** The **GetCapabilities** URL, not a tile URL. */
  href: string;
  layer: string;
  style?: string;
  /** Media type, for parity with `wms`; a client without it asks for `image/png`. */
  format?: string;
  tile_matrix_set?: string;
  /**
   * A RESTful tile URL template — `.../{TileMatrix}/{TileRow}/{TileCol}.png`,
   * or an XYZ-shaped one — that makes the capabilities fetch unnecessary.
   * "A client with a `template` SHOULD use it and skip the capabilities
   * document; a client without one MUST fetch capabilities or report the layer
   * skipped."
   */
  template?: string;
  dimensions?: Record<string, string>;
}

export interface MapLibreStyleSource extends SourceBase {
  type: 'maplibre-style';
  href: string;
}

/**
 * Data the reader must supply — a file on the authoring machine, not a URL.
 * Valid in a working document, non-conforming in a published one.
 */
export interface LocalSource extends SourceBase {
  type: 'local';
  name: string;
  media_type?: string;
  size?: number;
}

export type Source =
  | PmtilesSource
  | TileJsonSource
  | XyzSource
  | CogSource
  | GeoJsonSource
  | GeoParquetSource
  | FlatGeobufSource
  | OgcTilesSource
  | WmsSource
  | WmtsSource
  | MapLibreStyleSource
  | LocalSource;

export interface Provenance {
  href: string;
  type?: string;
  asset?: string;
  [k: string]: unknown;
}

/** A MapLibre style layer, loosely typed: we validate what we read. */
export interface MapLibreStyleLayer {
  id: string;
  type:
    | 'fill'
    | 'line'
    | 'symbol'
    | 'circle'
    | 'heatmap'
    | 'fill-extrusion'
    | 'raster'
    | 'hillshade'
    | 'background'
    | string;
  source?: string;
  'source-layer'?: string;
  minzoom?: number;
  maxzoom?: number;
  filter?: unknown;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
  metadata?: unknown;
  [k: string]: unknown;
}

export interface StyleObject {
  href?: string;
  layers?: MapLibreStyleLayer[];
  [k: string]: unknown;
}

export interface Group {
  id: string;
  title?: string;
  visibility_mode?: 'independent' | 'exclusive';
  /** `id` of another Group Object; absent means top-level. Cycles are invalid. */
  parent?: string;
  [k: string]: unknown;
}

export type LegendSymbol =
  | { type: 'fill'; color: string; opacity?: number; outline?: string; outline_width?: number }
  | { type: 'line'; color: string; width?: number; dash?: number[]; opacity?: number }
  | {
      type: 'circle';
      color: string;
      radius?: number;
      outline?: string;
      outline_width?: number;
      opacity?: number;
    }
  | { type: 'gradient'; stops: Array<{ color: string; value?: number | string }> }
  | { type: 'image'; href: string };

export interface LegendEntry {
  label: string;
  symbol: LegendSymbol;
  /** Which values of the Legend's `field` this entry covers: discrete values or `[min, max]` pairs. */
  values?: unknown[];
  [k: string]: unknown;
}

export interface Legend {
  title?: string;
  /** The attribute (vector) or band (raster) the entries classify. */
  field?: string;
  entries: LegendEntry[];
  [k: string]: unknown;
}

export interface Popup {
  attributes: string[];
  /**
   * Removed from the spec. Legacy 0.1.0 alias: `trigger: "hover"` reads as a
   * `tooltip`. Read, never written.
   */
  trigger?: 'click' | 'hover';
  [k: string]: unknown;
}

/** Which input gestures move the camera. All default to `true`. */
export interface Interaction {
  scroll_zoom?: boolean;
  drag_pan?: boolean;
  drag_rotate?: boolean;
  touch_zoom?: boolean;
  touch_rotate?: boolean;
  keyboard?: boolean;
  [k: string]: unknown;
}

/** The object form of `projection`; the string form is shorthand for `code`. */
export interface ProjectionObject {
  code: string;
  /** PROJ string or WKT2. */
  def?: string;
  extent?: Bbox;
  [k: string]: unknown;
}

/** Which style dialect the document's stylesheets are written in. */
export interface StyleSpec {
  dialect: string;
  min_version?: string;
  [k: string]: unknown;
}

export interface Link {
  href: string;
  rel: string;
  type?: string;
  title?: string;
  [k: string]: unknown;
}

export interface MapLayer {
  id: string;
  title?: string;
  description?: string;
  attribution?: string;
  bbox?: Bbox;
  source: Source;
  provenance?: Provenance;
  style?: StyleObject;
  opacity?: number;
  visible?: boolean;
  /** Inclusive: shown at zoom >= minzoom. */
  minzoom?: number;
  /** Exclusive: shown at zoom < maxzoom. */
  maxzoom?: number;
  slot?: 'below-labels' | 'above-labels';
  group?: string;
  /** Shown on click (or tap). */
  popup?: Popup;
  /** Same shape as `popup`, shown on hover. Ignored for imagery sources. */
  tooltip?: Popup;
  /** Indicate the feature under the cursor. Default `false`. */
  highlight?: boolean;
  legend?: Legend;
  /** maplibre: vendor extension, Layer scope. */
  'maplibre:paint-overrides'?: Record<string, unknown>;
  [k: string]: unknown;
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
  /** Preview image: absolute URL, document-relative URL, or a `data:` URI. */
  thumbnail?: string;
  view?: View;
  extent?: Extent;
  interaction?: Interaction;
  projection?: string | ProjectionObject;
  basemap?: MapLayer;
  layers?: MapLayer[];
  groups?: Group[];
  legend?: Legend;
  links?: Link[];
  style_spec?: StyleSpec;
  extensions?: string[];
  /** maplibre: vendor extension, Map scope. */
  'maplibre:light'?: Record<string, unknown>;
  'maplibre:sky'?: Record<string, unknown>;
  'maplibre:terrain'?: { source: Record<string, unknown>; exaggeration?: number };
  'maplibre:projection'?: Record<string, unknown>;
  'maplibre:transition'?: Record<string, unknown>;
  [k: string]: unknown;
}

/**
 * The spec's [Layer status](https://github.com/cholmes/cng-map-spec#layer-status)
 * vocabulary: "The vocabulary is closed and deliberately small", so that one
 * broken map opened in two clients is described the same way. These seven
 * terms and no others — in particular there is no private `unsupported`,
 * `dropped` or `info`, which is what this client used to report and what made
 * its diagnostics incomparable with anyone else's.
 *
 * - `loading` — the layer's source or style is being fetched.
 * - `loaded` — drawn as the document asks. Used here for notes that cost the
 *   reader nothing: a field the spec says to ignore, a count of features read.
 * - `approximated` — drawn, but not as authored. Carries a reason.
 * - `hidden` — not drawn because `visible` is `false`, or the reader turned it off.
 * - `hidden-by-group` — an exclusive group gave the slot to another member,
 *   which the reason names.
 * - `skipped` — not drawn and not attempted. A fact about this client.
 * - `failed` — attempted and did not load. A fact about the server.
 */
export type LayerStatus =
  | 'loading'
  | 'loaded'
  | 'approximated'
  | 'hidden'
  | 'hidden-by-group'
  | 'skipped'
  | 'failed';

/**
 * One reported thing, per layer or at map level. "Map-level status … Clients
 * SHOULD report these at map level with the same vocabulary … The vocabulary
 * does not grow a second spelling for the document; only the subject changes."
 */
export interface Diagnostic {
  /** Where: `layer.id`, or `layer.id/style-layer.id`, or `map`. */
  scope: string;
  kind: LayerStatus;
  /** The construct: a paint property name, a source type, an expression operator. */
  construct: string;
  message: string;
}
