export { applyMapDocument, unimplementedExtensionWarnings, IMPLEMENTED_EXTENSIONS } from './applyMapDocument.js';
export type { ApplyMapDocumentResult, ApplyMapDocumentOptions } from './applyMapDocument.js';

export { applyView, flyToPlan } from './view.js';
export type { ApplyViewOptions } from './view.js';

export { wirePopups, normalizePopupFields } from './popup.js';
export type { PopupController } from './popup.js';

export { applyInteraction, interactionActive, interactionField } from './interaction.js';

export { projectionCode, resolvedProjectionCode, isProjectionRegistered, projectionWarnings } from './projection.js';

export { getLegendPanels } from './legend.js';
export type { LegendPanel } from './legend.js';

export { applyGroupExclusivity, setExclusiveLayer, buildGroupTree } from './groups.js';
export type { GroupNode } from './groups.js';

export { findLabelBoundaryLayer, labelSplit, LABEL_BOUNDARY_ID } from './basemap.js';
export type { LabelSplitPlan } from './basemap.js';
export { mergePatch, resolveStyleLayers, DEFAULT_PORTRAYAL } from './style.js';

export { findLayerById, getLayerPopup } from './layer.js';

export {
  getCurrentView,
  exportMapDocument,
  exportMapDocumentWithReport,
  serializeMapDocument,
  slugifyTitle,
  parseMapDocument,
} from './export.js';

export { FAST_TILE_HOSTS, orderFastTilesFirst } from './sources/index.js';
export { resolveHref, getBaseUrl, restoreTemplateBraces } from './resolve.js';
export { resolutionAtZoom, specExtentZoomToOlView } from './zoom.js';

export type {
  MapDocument,
  LayerObject,
  Source,
  StyleObject,
  GroupObject,
  LegendObject,
  LegendEntry,
  LegendSymbol,
  PopupObject,
  LinkObject,
  MapView,
  MapExtent,
  InteractionObject,
  ProjectionObject,
  StyleSpecObject,
  SourceAuth,
  SourcePurpose,
  LocalSource,
  Provenance,
  Bbox,
  LayerStatus,
  StatusEntry,
} from './types.js';
