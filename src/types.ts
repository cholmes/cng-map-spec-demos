/**
 * TypeScript types for the Cloud-Native Map specification (v0.1.x).
 * Mirrors ~/repos/cng-map-spec/README.md and json-schema/schema.json.
 *
 * Per the spec's general rule, unknown fields MUST be ignored, so every
 * object type here is deliberately open (`[key: string]: unknown`-free but
 * additionalProperties-friendly via optional fields only). We do not model
 * the inline STAC profile (asset/link/render source refs) — this library
 * implements the standalone `.map.json` document only.
 */

export type Bbox4 = [number, number, number, number];
export type Bbox6 = [number, number, number, number, number, number];
export type Bbox = Bbox4 | Bbox6;

/**
 * The opening camera: either `bbox`, or `center` **and** `zoom`.
 * Per spec, **`bbox` wins when both are present** ("a document carrying
 * both is one an editor re-saved, and the box is the authored intent").
 */
export interface MapView {
  /** The opening view as a bounding box in WGS 84, 4 numbers; clients fit it to the viewport. */
  bbox?: Bbox4;
  center?: [number, number];
  zoom?: number;
  bearing?: number;
  pitch?: number;
}

/**
 * The spec's closed per-layer status vocabulary (see "Layer status").
 * A status is a client-side report, never written into a document.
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
 * One status report. `layerId` absent means the subject is the map itself
 * (the spec's "map-level status", same vocabulary, only the subject
 * changes). `approximated`, `skipped` and `failed` always carry a reason.
 */
export interface StatusEntry {
  layerId?: string;
  status: LayerStatus;
  reason?: string;
}

export interface MapExtent {
  bbox?: Bbox;
  /** `[min, max]`, the zooms the reader can reach, both **inclusive**. */
  zoom_range?: [number, number];
  /** @deprecated 0.1.0 spelling; read as a legacy alias, never written. `zoom_range` wins when both are present. */
  minzoom?: number;
  /** @deprecated 0.1.0 spelling; read as a legacy alias, never written. `zoom_range` wins when both are present. */
  maxzoom?: number;
}

/**
 * Which input gestures move the camera. Every field defaults to `true`.
 * Clients honouring embedding SHOULD respect these.
 */
export interface InteractionObject {
  scroll_zoom?: boolean;
  drag_pan?: boolean;
  drag_rotate?: boolean;
  touch_zoom?: boolean;
  touch_rotate?: boolean;
  keyboard?: boolean;
}

/**
 * Object form of `projection`, for projections an authority code alone
 * does not deliver. The string form is shorthand for `code`.
 */
export interface ProjectionObject {
  code: string;
  /** PROJ string or WKT2 definition, for clients without a registry lookup. */
  def?: string;
  /** Validity extent in the projected CRS's own units, 4 numbers. */
  extent?: [number, number, number, number];
}

/** Which style dialect the document's stylesheets are written in. Absent means `{dialect: "maplibre"}`. */
export interface StyleSpecObject {
  dialect: string;
  min_version?: string;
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

/** What a source needs in order to be fetched — a hint, never the secret itself. */
export interface SourceAuth {
  scheme: 'none' | 'query-param' | 'header' | 'referrer-restricted' | 'oauth';
  /** The parameter or header name the credential goes in, where the scheme has one. */
  name?: string;
}

/** Why an alternate delivery exists; the containing source is `primary` by definition. */
export type SourcePurpose = 'primary' | 'faster' | 'fallback' | 'lower-fidelity' | 'rendered';

export interface SourceBase {
  type: SourceType;
  href?: string;
  /** Total transfer size of this delivery in bytes, approximate. */
  size?: number;
  /** Authority code for the grid the source's own data sits on (independent of the display `projection`). */
  crs?: string;
  /** What the source needs in order to be fetched, never the secret itself. */
  auth?: SourceAuth;
  /** Why this delivery exists; informs alternate choice. */
  purpose?: SourcePurpose;
  /**
   * Other deliveries of the same data, in the author's order of
   * preference after this source. Entries MUST NOT carry `alternates` of
   * their own (we don't recurse into a nested `alternates` even if a
   * non-conforming document has one).
   */
  alternates?: Source[];
}

export interface PmtilesSource extends SourceBase {
  type: 'pmtiles';
  href: string;
  data_type?: 'vector' | 'raster';
  source_layers?: string[];
}

export interface TilejsonSource extends SourceBase {
  type: 'tilejson';
  href: string;
  data_type?: 'vector' | 'raster';
}

export interface XyzSource extends SourceBase {
  type: 'xyz';
  href: string;
  format?: 'png' | 'jpeg' | 'webp' | 'mvt';
  min_tile_zoom?: number;
  max_tile_zoom?: number;
  bounds?: Bbox4;
  scheme?: 'xyz' | 'tms';
  servers?: string[];
}

export interface CogSource extends SourceBase {
  type: 'cog';
  href: string;
  bidx?: number[];
  rescale?: [number, number][];
  nodata?: number;
  colormap_name?: string;
  colormap?: Record<string, unknown>;
  color_formula?: string;
  expression?: string;
  resampling?: string;
}

export interface GeojsonSource extends SourceBase {
  type: 'geojson';
  href?: string;
  data?: GeoJSON.GeoJSON;
}

export interface GeoparquetSource extends SourceBase {
  type: 'geoparquet';
  href: string;
}

export interface FlatgeobufSource extends SourceBase {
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
  dimensions?: Record<string, unknown>;
}

export interface WmtsSource extends SourceBase {
  type: 'wmts';
  /** The GetCapabilities URL (the type's one exception to "no capabilities document"). */
  href: string;
  layer: string;
  style?: string;
  tile_matrix_set?: string;
  dimensions?: Record<string, unknown>;
  /**
   * A RESTful tile URL template (`.../{TileMatrix}/{TileRow}/{TileCol}.png`,
   * or an XYZ-shaped one) that "makes the capabilities fetch unnecessary":
   * a client with one SHOULD use it and skip the capabilities document.
   */
  template?: string;
  /** Requested image media type; a client without one "asks for `image/png` and may be refused". */
  format?: string;
}

export interface MaplibreStyleSource extends SourceBase {
  type: 'maplibre-style';
  href: string;
}

/**
 * Data the reader must supply — a file on the authoring machine, not a
 * URL. Valid in a working document, non-conforming in a published one.
 * Clients opening one report the layer skipped with `name` as the reason.
 */
export interface LocalSource extends SourceBase {
  type: 'local';
  name: string;
  media_type?: string;
  size?: number;
}

export type Source =
  | PmtilesSource
  | TilejsonSource
  | XyzSource
  | CogSource
  | GeojsonSource
  | GeoparquetSource
  | FlatgeobufSource
  | OgcTilesSource
  | WmsSource
  | WmtsSource
  | MaplibreStyleSource
  | LocalSource;

export interface Provenance {
  href: string;
  type?: string;
  asset?: string;
}

export interface StyleObject {
  href?: string;
  layers?: Record<string, unknown>[];
}

export interface GroupObject {
  id: string;
  title?: string;
  visibility_mode?: 'independent' | 'exclusive';
  /**
   * `id` of another Group Object: groups nest through parent pointers,
   * structuring the layer switcher only — `layers` stays the single
   * source of draw order at any depth. A cycle makes the document
   * invalid; clients treat the groups in one as top-level.
   */
  parent?: string;
}

export type LegendSymbol =
  | { type: 'fill'; color: string; opacity?: number; outline?: string; outline_width?: number }
  | { type: 'line'; color: string; width?: number; dash?: number[]; opacity?: number }
  | { type: 'circle'; color: string; radius?: number; outline?: string; outline_width?: number; opacity?: number }
  | { type: 'gradient'; stops: { color: string; value?: number }[] }
  | { type: 'image'; href: string };

export interface LegendEntry {
  label: string;
  symbol: LegendSymbol;
  /**
   * Which data values of the Legend's `field` this entry covers:
   * discrete values (`["CA", "OR"]`) or `[min, max]` pairs for ranges.
   * Give `field` whenever `values` is present.
   */
  values?: unknown[];
}

export interface LegendObject {
  title?: string;
  /**
   * The attribute (vector) or band (raster) the entries classify; lets
   * clients wire the legend to filtering without parsing expressions.
   * Also proposed to Portolan as a standalone mini-spec (identical
   * definition): portolan-sdi/portolan-spec#340.
   */
  field?: string;
  entries: LegendEntry[];
}

export interface PopupObject {
  attributes: string[];
  /**
   * @deprecated Removed from the spec: `popup` shows on click, the
   * separate `tooltip` field shows on hover. Read as a legacy alias
   * (`trigger: "hover"` reads as a tooltip); never written.
   */
  trigger?: 'click' | 'hover';
}

export interface LinkObject {
  href: string;
  rel: string;
  type?: string;
  title?: string;
}

export interface LayerObject {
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
  minzoom?: number;
  maxzoom?: number;
  slot?: 'below-labels' | 'above-labels';
  group?: string;
  popup?: PopupObject;
  /** Same shape as `popup`, shown on hover. Touch-only clients ignore it. Ignored for imagery sources. */
  tooltip?: PopupObject;
  /** Default `false`. The client SHOULD indicate the feature under the cursor; one that cannot MUST report the layer `approximated`. */
  highlight?: boolean;
  legend?: LegendObject;
  // Vendor extension fields (e.g. `maplibre:paint-overrides`) pass through
  // untouched; we read them defensively with bracket access where honored.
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
   * Preview image for galleries/link cards: absolute URL, relative URL,
   * or a `data:image/...` URI. Nothing to render in a map engine — this
   * library does not generate or display it, just carries it through.
   */
  thumbnail?: string;
  view?: MapView;
  extent?: MapExtent;
  interaction?: InteractionObject;
  projection?: string | ProjectionObject;
  style_spec?: StyleSpecObject;
  basemap?: LayerObject;
  layers?: LayerObject[];
  groups?: GroupObject[];
  legend?: LegendObject;
  links?: LinkObject[];
  extensions?: string[];
  [key: string]: unknown;
}
