import type Map from 'ol/Map.js';
import type BaseLayer from 'ol/layer/Base.js';
import type { MapDocument } from './types.js';
import { getBaseUrl } from './resolve.js';
import { resolveBasemap } from './basemap.js';
import { buildOverlayLayer } from './layer.js';
import { applyView } from './view.js';
import { applyGroupExclusivity } from './groups.js';
import { applyInteraction } from './interaction.js';
import { projectionCode, projectionWarnings } from './projection.js';

export interface ApplyMapDocumentResult {
  doc: MapDocument;
  baseUrl?: string;
  /** Layer ids skipped because their source type/fetch failed. */
  skippedLayerIds: string[];
  /** Every warning surfaced while building the map, including skipped-layer reasons. */
  warnings: string[];
}

/**
 * Render a Cloud-Native Map document into an existing `ol/Map`, following
 * the spec's "Rendering a map document" algorithm:
 *
 * 1. Resolve the basemap (whole-style for `maplibre-style`, a synthesized
 *    single layer otherwise).
 * 2. Build each overlay layer bottom to top, resolving its source and
 *    style and applying the merge rules.
 * 3. Enforce exclusive-group visibility.
 * 4. Apply the view and extent constraints.
 *
 * Per "Unsupported source types", a layer whose source fails to build is
 * skipped (with a warning collected in the result) rather than failing
 * the whole map; most other failures (a malformed document, an
 * unreachable basemap) still reject the returned promise, since there is
 * no map left to render without them.
 */
export async function applyMapDocument(map: Map, docOrUrl: MapDocument | string): Promise<ApplyMapDocumentResult> {
  let doc: MapDocument;
  let retrievedFrom: string | undefined;
  if (typeof docOrUrl === 'string') {
    retrievedFrom = docOrUrl;
    const res = await fetch(docOrUrl);
    if (!res.ok) throw new Error(`applyMapDocument: could not fetch ${docOrUrl} (${res.status})`);
    doc = (await res.json()) as MapDocument;
  } else {
    doc = docOrUrl;
  }

  if (doc.type !== 'Map') throw new Error(`applyMapDocument: document "type" must be "Map", got "${doc.type}"`);
  if (!/^0\.1\./.test(doc.map_version ?? '')) {
    // eslint-disable-next-line no-console
    console.warn(`[cng-map-openlayers] applyMapDocument: map_version "${doc.map_version}" is not a known 0.1.x version; proceeding anyway per the spec's version-tolerance rule.`);
  }

  const baseUrl = getBaseUrl(doc, retrievedFrom);
  const projection = projectionCode(doc.projection);
  const warnings: string[] = [];
  const skippedLayerIds: string[] = [];
  warnings.push(...projectionWarnings(doc.projection));

  const basemapResult = await resolveBasemap(doc.basemap, baseUrl, projection);
  warnings.push(...basemapResult.warnings);

  const belowLabels: BaseLayer[] = [];
  const aboveLabels: BaseLayer[] = [];
  for (const layerObject of doc.layers ?? []) {
    try {
      const built = await buildOverlayLayer(layerObject, baseUrl, projection);
      warnings.push(...built.warnings);
      (layerObject.slot === 'above-labels' ? aboveLabels : belowLabels).push(built.layer);
    } catch (err) {
      skippedLayerIds.push(layerObject.id);
      warnings.push(`layer "${layerObject.id}" skipped: ${(err as Error).message}`);
    }
  }

  const finalLayers = [
    ...basemapResult.layers.slice(0, basemapResult.labelSplitIndex),
    ...belowLabels,
    ...basemapResult.layers.slice(basemapResult.labelSplitIndex),
    ...aboveLabels,
  ];

  map.getLayers().clear();
  for (const layer of finalLayers) map.addLayer(layer);

  applyGroupExclusivity(map, doc.groups);
  applyView(map, doc);
  applyInteraction(map, doc.interaction);

  map.set('cng-doc', doc);
  map.set('cng-groups', doc.groups ?? []);
  map.set('cng-legend', doc.legend);
  map.set('cng-attribution', doc.attribution);

  return { doc, baseUrl, skippedLayerIds, warnings };
}
