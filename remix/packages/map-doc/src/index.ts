// @cng-map-remix/map-doc — a Cloud-Native Map v0.1.0 library.
//
// Shaped like a future @cngeo package: no DOM, no map library, no network
// except where a caller hands in a `fetch`. Everything a client needs to read,
// check, plan, fork and publish a map document, and to move layers between
// this model and @cngeo/spec's LayerSpec.

export const MAP_DOC_VERSION = '0.1.0';

export type {
  AuthHint,
  CogSource,
  Extent,
  FlatGeobufSource,
  GeoJsonSource,
  GeoParquetSource,
  Group,
  Interaction,
  Layer,
  Legend,
  LegendEntry,
  Link,
  LocalSource,
  MapDocument,
  Projection,
  SourcePurpose,
  StyleSpec,
  MapLibreStyleSource,
  OgcTilesSource,
  PmtilesSource,
  Popup,
  Provenance,
  Slot,
  Source,
  SourceBase,
  SourceType,
  Style,
  StyleLayer,
  SymbolSpec,
  TileJsonSource,
  Unknown,
  View,
  WmsSource,
  WmtsSource,
  XyzSource,
} from './types.ts';
export { DATA_SOURCE_TYPES, DUAL_SOURCE_TYPES, IMAGERY_SOURCE_TYPES, MAP_MEDIA_TYPE, MAP_SUFFIX, MAP_VERSION, SOURCE_TYPES } from './types.ts';

export { extentZoomRange, normalizeCrsCode, normalizeMapDocument } from './normalize.ts';

export type { DetectableExtension } from './extensions.ts';
export { declareExtensions, DETECTABLE_EXTENSIONS, detectExtensions, EXTENSION_BASE, extensionUri, IMPLEMENTED_EXTENSIONS, unknownExtensions } from './extensions.ts';

export { groupParentCycles } from './groups.ts';

export { wmtsTileTemplate } from './wmts.ts';
export { isWebMercatorQuadLike, ogcTilesTemplate } from './ogc-tiles.ts';

export type { CogRenderParams, CogSampleLayout } from './cog.ts';
export { cogFloatTextureFormat, cogRenderParams, MAX_NORMALIZED_BITS, SAMPLE_FORMAT, shaderRescale } from './cog.ts';

export { COLORMAP_NAMES, colormapTable } from './colormaps.ts';

export type { Issue, ValidationResult } from './validate.ts';
export { formatIssues, overlays, parseMapDocument, styleApplies, THUMBNAIL_WARN_BYTES, validateMapDocument } from './validate.ts';

export type { ForkOptions, LineageEntry, StacItemOptions } from './document.ts';
export {
  absolutizeMap,
  blankMap,
  carriedFieldNotes,
  documentBase,
  effectiveBBox,
  flatten,
  forkMap,
  inlinableLocalLayers,
  isAbsolute,
  layersBBox,
  lineage,
  linkRel,
  linksOf,
  linksRel,
  localLayers,
  mapToStacItem,
  refreshUses,
  unresolvedReferences,
  usesLinks,
} from './document.ts';

export type { LayerOutcome, LayerState, LayerStateKind } from './status.ts';
export { basemapCover, failureReason, groupHolder, layerState } from './status.ts';

export type { Delivery } from './delivery.ts';
export { actOnFailure, chooseDelivery, deliveries, deliveryAfter, deliveryOrder, FAST_TILE_HOSTS, isDegradingPurpose, isFastTileDelivery, layerAsDelivered, withAlternate, withDelivery } from './delivery.ts';

export type { ParquetFeaturesResult } from './geoparquet.ts';
export { decodeRowGeometry, featuresFromParquetRows, wkbToGeoJson } from './geoparquet.ts';

export type { ThumbnailOptions } from './thumbnail.ts';
export { canvasToThumbnail, extractDataThumbnail, isDataThumbnail, isSuspectThumbnail, THUMBNAIL_HEIGHT, THUMBNAIL_MAX_BYTES, THUMBNAIL_MIN_BYTES, THUMBNAIL_WIDTH, withoutDataThumbnail } from './thumbnail.ts';

export type { ThumbnailStore } from './thumbnail-store.ts';
export { localStorageThumbnailStore, memoryThumbnailStore, openThumbnailStore } from './thumbnail-store.ts';

export type { BindingOptions, BindingResult, MergedStyle, MergeOptions, ResolvedStyle, SpriteRef } from './style.ts';
export {
  bindStyleLayers,
  defaultPortrayal,
  IGNORED_STYLE_DOC_KEYS,
  labelBoundary,
  LABEL_BOUNDARY_LAYER_ID,
  labelBoundaryId,
  mergeGlyphs,
  mergeSprites,
  mergeStyle,
  namespacedId,
  resolveStyle,
  STYLE_DOC_KEYS,
} from './style.ts';

export type { CameraTransition } from './camera.ts';
export { FLY_MAX_DURATION_MS, planCameraTransition, viewDeltaNegligible } from './camera.ts';

export type { PlanEntry, RenderPlan, ResolvedView, SwitcherGroup, SwitcherNode } from './render-plan.ts';
export { activeAttribution, applyExclusiveToggle, buildRenderPlan, defaultView, slotOrder } from './render-plan.ts';

export type { Conversion, FromLayerSpecOptions, LayerAttribution, LayerKind, LayerSpec } from './layerspec.ts';
export { fromLayerSpec, LAYER_SPEC, timelineAsExclusiveGroup, toLayerSpec } from './layerspec.ts';

export type { CatalogIndexDoc, HostedStyle, RasterSet, TileServiceCatalog, TileServiceMatch, Tileset } from './tile-service.ts';
export { boundsAsWgs84, looksProjected, mercatorToWgs84, sameCatalog, TILE_SERVICE_INDEX, TILE_SERVICE_ROOT, TileService, withPreset } from './tile-service.ts';

export {
  isLocalLayer,
  layerForLocalFile,
  LOCAL_SCHEME,
  localHref,
  localRef,
  localWarning,
  providedLocalFile,
  provideLocalFile,
  refFor,
  sourceTypeForFilename,
  withoutLocalLayers,
} from './local.ts';

export type { BasemapChoice, CustomBasemapInput, CustomBasemapKind } from './basemaps.ts';
export { BASEMAP_CHOICES, basemapChoice, customBasemap, DEFAULT_BASEMAP_KEY, matchBasemap } from './basemaps.ts';
