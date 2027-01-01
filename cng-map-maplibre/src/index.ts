/**
 * Cloud-Native Map support for MapLibre GL JS, as a plugin.
 *
 * The same code that [cholmes/maplibre-gl-js tree `cng-map`](https://github.com/cholmes/maplibre-gl-js/tree/cng-map)
 * carries inside the library, here against the published `maplibre-gl` package: nothing about
 * reading a map document needs a renderer's internals.
 */
export {applyMapDocument, defaultBounds} from './apply_map_document.ts';
export {
    LABEL_BOUNDARY_ID,
    PREFERRED_TILE_HOSTS,
    buildMapDocumentStyle,
    chooseDelivery,
    deliversVectorData,
    isRenderableCrs,
    labelBoundaryIndex,
    mergeMapDocument,
    mergePatch,
    normalizeCrs,
    resolveReference,
    resolveTemplate
} from './build_style.ts';
export {MAP_DOCUMENT_VERSION, isMapDocument} from './map_document.ts';
export {MAPLIBRE_EXTENSION_SCHEMA, TERRAIN_SOURCE_ID, applyMapLibreExtension, applyPaintOverrides} from './maplibre_extension.ts';

export type {ApplyMapDocumentOptions, MapDocumentResult} from './apply_map_document.ts';
export type {MapDocumentOptions, MapDocumentResources} from './build_style.ts';
export type {
    BuiltMapDocument,
    MapDocumentExtent,
    MapDocumentGroup,
    MapDocumentInteraction,
    MapDocumentLayer,
    MapDocumentLayerState,
    MapDocumentLegend,
    MapDocumentLegendSymbol,
    MapDocumentLink,
    MapDocumentPopup,
    MapDocumentProvenance,
    MapDocumentSource,
    MapDocumentSourceType,
    MapDocumentSpecification,
    MapDocumentStatus,
    MapDocumentStatusTerm,
    MapDocumentStyle,
    MapDocumentView,
    MapDocumentWarning
} from './map_document.ts';
export type {
    MapLibreMapDocumentExtension,
    MapLibreMapDocumentLayerExtension,
    MapLibreTerrainExtension
} from './maplibre_extension.ts';
