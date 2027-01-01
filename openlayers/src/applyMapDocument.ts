import type Map from 'ol/Map.js';
import type BaseLayer from 'ol/layer/Base.js';
import type { MapDocument, StatusEntry } from './types.js';
import { getBaseUrl } from './resolve.js';
import { resolveBasemap } from './basemap.js';
import { buildOverlayLayer } from './layer.js';
import { applyView, type ApplyViewOptions } from './view.js';
import { applyGroupExclusivity, buildGroupTree } from './groups.js';
import { applyInteraction } from './interaction.js';
import { resolvedProjectionCode, projectionWarnings } from './projection.js';
import { statusOfError } from './sources/index.js';

export interface ApplyMapDocumentResult {
  doc: MapDocument;
  baseUrl?: string;
  /** Layer ids skipped because their source type/fetch failed. */
  skippedLayerIds: string[];
  /** Every warning surfaced while building the map, including skipped-layer reasons. */
  warnings: string[];
  /**
   * The same report in the spec's closed [status
   * vocabulary](#layer-status): one entry per overlay layer, plus
   * map-level entries (no `layerId`) for conditions with no layer to
   * report against — an ignored `projection`, an unhonoured `view.pitch`,
   * a cycle in `groups`. `warnings` and `skippedLayerIds` are kept
   * alongside it; this is the machine-readable form of the same facts, so
   * that "one broken map opened in two clients is described the same way".
   */
  statuses: StatusEntry[];
}

/**
 * An official extension identifier: `extensions/<name>/schema.json` under the
 * spec repository's pages. Any other `extensions` entry is a vendor
 * extension, silently ignored per the unknown-fields rule.
 */
const OFFICIAL_EXTENSION_URI = /^https:\/\/cholmes\.github\.io\/cng-map-spec\/extensions\/([a-z0-9-]+)\/schema\.json$/;

/**
 * Official extensions this client implements: it reads their fields and either
 * acts on them or reports the precise degradation where the field appears.
 *
 * - `styles` — style.ts via ol-mapbox-style.
 * - `legends` — legend.ts.
 * - `popups` — popup.ts (`popup`/`tooltip`/`highlight`).
 * - `groups` — groups.ts (switcher tree, exclusive visibility).
 * - `projections` — projection.ts (registered codes honoured; an
 *   unregistered one is reported `approximated` where the field appears).
 * - `alternates` — the candidate walk in sources/index.ts.
 * - `ogc-services` — sources/wms.ts and sources/wmts.ts.
 * - `controls` — interaction.ts.
 *
 * Not here, so declaring them draws a map-level `approximated` note:
 * `provenance`, `filters`, `annotations`, `session-delta`, and `maplibre`
 * (only `maplibre:paint-overrides` gets a per-layer warning; light, sky,
 * terrain and transition are ignored with no OL equivalent).
 */
export const IMPLEMENTED_EXTENSIONS: ReadonlySet<string> = new Set([
  'styles',
  'legends',
  'popups',
  'groups',
  'projections',
  'alternates',
  'ogc-services',
  'controls'
]);

/**
 * One warning per *official* extension the document declares that this client
 * does not implement, named by short name; the caller reports each as a
 * map-level `approximated` status. Vendor extensions (any other URI) stay
 * silently ignored per the unknown-fields rule.
 */
export function unimplementedExtensionWarnings(extensions: string[] | undefined): string[] {
  const out: string[] = [];
  for (const uri of extensions ?? []) {
    if (typeof uri !== 'string') continue;
    const name = OFFICIAL_EXTENSION_URI.exec(uri)?.[1];
    if (name && !IMPLEMENTED_EXTENSIONS.has(name)) {
      out.push(
        `document declares the official "${name}" extension, which this client does not implement; its fields are ignored and the map is drawn without them.`
      );
    }
  }
  return out;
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
export interface ApplyMapDocumentOptions {
  /**
   * Camera handling when a document was already showing: fly to the new
   * document's view (default) or jump. See `ApplyViewOptions.animate`.
   */
  animate?: boolean;
}

export async function applyMapDocument(
  map: Map,
  docOrUrl: MapDocument | string,
  options?: ApplyMapDocumentOptions,
): Promise<ApplyMapDocumentResult> {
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
  const projection = resolvedProjectionCode(doc.projection);
  const warnings: string[] = [];
  const skippedLayerIds: string[] = [];
  const statuses: StatusEntry[] = [];
  const mapWarning = (message: string): void => {
    warnings.push(message);
    statuses.push({ status: 'approximated', reason: message });
  };
  for (const message of projectionWarnings(doc.projection)) mapWarning(message);
  for (const message of unimplementedExtensionWarnings(doc.extensions)) mapWarning(message);

  const basemapResult = await resolveBasemap(doc.basemap, baseUrl, projection);
  warnings.push(...basemapResult.warnings);

  const belowLabels: BaseLayer[] = [];
  const aboveLabels: BaseLayer[] = [];
  for (const layerObject of doc.layers ?? []) {
    try {
      const built = await buildOverlayLayer(layerObject, baseUrl, projection);
      warnings.push(...built.warnings);
      const slot = layerObject.slot ?? 'below-labels';
      const reasons = [...built.warnings];
      // Degraded placement: a `below-labels` overlay this client had to
      // put above the whole basemap is `approximated`, named per layer —
      // "a silent approximation is not [conforming]". But only where there
      // *is* a basemap: "with no `basemap` in the document there are no
      // labels for `below-labels` to be below", nothing is lost by placing
      // every overlay above the empty basemap, and "a client MUST NOT
      // report `slot` degraded on a basemap-less map". (`resolveBasemap`
      // returns no `placementDegraded` for a missing basemap; the explicit
      // test is here so the rule survives a change to either side.)
      if (doc.basemap && slot === 'below-labels' && basemapResult.placementDegraded) {
        const reason = `layer "${layerObject.id}": ${basemapResult.placementDegraded}`;
        warnings.push(reason);
        reasons.push(reason);
      }
      (slot === 'above-labels' ? aboveLabels : belowLabels).push(built.layer);

      if (layerObject.visible === false) {
        statuses.push({ layerId: layerObject.id, status: 'hidden', reason: '"visible" is false in the document.' });
      } else if (reasons.length) {
        statuses.push({ layerId: layerObject.id, status: 'approximated', reason: reasons.join(' ') });
      } else {
        statuses.push({ layerId: layerObject.id, status: 'loaded' });
      }
    } catch (err) {
      const status = statusOfError(err);
      skippedLayerIds.push(layerObject.id);
      const reason = (err as Error).message;
      warnings.push(`layer "${layerObject.id}" ${status}: ${reason}`);
      statuses.push({ layerId: layerObject.id, status, reason });
    }
  }

  // When the slot could not be honoured, `labelSplitIndex` is the end of
  // the basemap and both slots land above it — never spliced under the
  // basemap's own fills and lines, which the spec forbids outright.
  const finalLayers = [
    ...basemapResult.layers.slice(0, basemapResult.labelSplitIndex),
    ...belowLabels,
    ...basemapResult.layers.slice(basemapResult.labelSplitIndex),
    ...aboveLabels,
  ];

  map.getLayers().clear();
  for (const layer of finalLayers) map.addLayer(layer);

  // An exclusive group's losers were `loaded`/`hidden` a moment ago;
  // `hidden-by-group` is the more specific answer and replaces it.
  for (const entry of applyGroupExclusivity(map, doc.groups)) {
    const previous = statuses.findIndex((s) => s.layerId === entry.layerId);
    if (previous >= 0) statuses.splice(previous, 1, entry);
    else statuses.push(entry);
  }
  const groupTree = buildGroupTree(doc.groups);
  for (const message of groupTree.warnings) mapWarning(message);
  for (const message of applyView(map, doc, options satisfies ApplyViewOptions | undefined)) mapWarning(message);
  applyInteraction(map, doc.interaction);

  map.set('cng-doc', doc);
  map.set('cng-groups', doc.groups ?? []);
  map.set('cng-group-tree', groupTree.roots);
  map.set('cng-legend', doc.legend);
  map.set('cng-attribution', doc.attribution);

  return { doc, baseUrl, skippedLayerIds, warnings, statuses };
}
