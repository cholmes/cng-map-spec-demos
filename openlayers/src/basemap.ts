import LayerGroup from 'ol/layer/Group.js';
import type BaseLayer from 'ol/layer/Base.js';
import { apply as applyMapboxStyle } from 'ol-mapbox-style';
import type { LayerObject, Source } from './types.js';
import { buildSourceLayer, orderFastTilesFirst } from './sources/index.js';
import { resolveHref } from './resolve.js';
import { normalizePopupFields } from './popup.js';

export interface GlStyleLayerLite {
  id: string;
  type: string;
  source?: string;
  layout?: { 'text-field'?: unknown };
}

export interface BasemapResult {
  /** The basemap's OL layers, bottom to top, flattened (not nested in a LayerGroup). */
  layers: BaseLayer[];
  /**
   * Index into `layers` where `slot: "below-labels"` overlays should be
   * spliced in (i.e. "render immediately below the layer that carries the
   * label boundary's source"). Equal to `layers.length` when there is no
   * label boundary (non-`maplibre-style` basemap, or a style with no
   * labeled symbol layer) — below-labels and above-labels then coincide,
   * matching the spec's own fallback ("else the end of the basemap's
   * layers").
   */
  labelSplitIndex: number;
  /**
   * Set when the `below-labels` slot cannot be honoured at all for this
   * basemap (see "Degraded placement"): the reason to report, per
   * affected overlay, as `approximated`. When set, `labelSplitIndex` is
   * `layers.length` — every overlay goes above the whole basemap.
   */
  placementDegraded?: string;
  warnings: string[];
}

/** The reserved id a basemap style uses to declare where its labels begin. */
export const LABEL_BOUNDARY_ID = 'cng:label-boundary';

/**
 * Find the spec's "label boundary".
 *
 * A style MAY **declare** the boundary with an empty `symbol` layer whose
 * id is exactly `cng:label-boundary`; clients "MUST prefer it to the
 * `text-field` heuristic", "MUST locate it by its id, and MUST NOT locate
 * it by position or index". So the reserved id wins outright — whatever
 * the layer's `type` or `layout` — and only then does the heuristic run:
 * the first `symbol` layer whose `layout` has a `text-field`, falling back
 * to the first `symbol` layer, else nothing.
 */
export function findLabelBoundaryLayer(layers: GlStyleLayerLite[]): GlStyleLayerLite | undefined {
  const declared = layers.find((layer) => layer.id === LABEL_BOUNDARY_ID);
  if (declared) return declared;

  let firstSymbol: GlStyleLayerLite | undefined;
  for (const layer of layers) {
    if (layer.type === 'symbol') {
      firstSymbol ??= layer;
      if (layer.layout?.['text-field'] !== undefined) return layer;
    }
  }
  return firstSymbol;
}

/**
 * Replicate `ol-mapbox-style`'s own layer-grouping rule (see
 * `ol-mapbox-style/src/apply.js`'s `processStyle()`): it walks
 * `glStyle.layers` once and starts a new OL layer whenever the current
 * style layer has no `source`, or a `source` different from the
 * immediately preceding style layer's — i.e. **consecutive runs** of the
 * same source become one OL layer, not a dedup by first occurrence (two
 * separated runs on the same source produce two separate OL layers). This
 * mirrors that exactly so our computed split index lines up with the OL
 * layers `apply()` actually produces.
 */
export function groupIntoRuns(layers: GlStyleLayerLite[]): GlStyleLayerLite[][] {
  const runs: GlStyleLayerLite[][] = [];
  let prevSource: string | undefined;
  for (const layer of layers) {
    if (!layer.source || layer.source !== prevSource || runs.length === 0) {
      runs.push([]);
    }
    runs[runs.length - 1].push(layer);
    prevSource = layer.source;
  }
  return runs;
}

/**
 * Resolve the basemap.
 *
 * For a `maplibre-style` source, the whole style is loaded with
 * `ol-mapbox-style`'s `apply()` onto a scratch `ol/layer/Group`. `apply()`
 * builds **one OL layer per style `source`** (not per style layer) — so to
 * splice overlays in "before the label boundary" at anything finer than
 * whole-source granularity is not possible through `ol-mapbox-style`'s
 * public API; the finest available seam is between two OL layers that
 * back two different sources. We compute the label boundary's source and
 * its position in the sources' first-reference order, then flatten the
 * group's layers (in that same order) into the main layer array, so
 * `applyMapDocument` can splice `below-labels` overlays in at that seam.
 *
 * **Degraded placement.** If the basemap style's labels and non-label
 * layers for the *same* source are interleaved (e.g. one vector source
 * backs both road casings below labels and road-name `symbol` layers above
 * them — a common real-world basemap shape, OpenFreeMap Liberty included),
 * both end up on the one OL layer `apply()` built for that source and
 * nothing can be inserted between them. The spec names this exact case and
 * forbids splicing anyway: an overlay spliced in at the only available
 * boundary "disappears under buildings and casings, which is worse than
 * ignoring the field". So when the seam is not exact we set
 * `labelSplitIndex` to `layers.length` (every overlay above the whole
 * basemap) and return `placementDegraded`, which `applyMapDocument`
 * reports as `approximated` once per affected `below-labels` layer.
 */
/**
 * Try building the basemap from exactly one Source Object candidate
 * (either `basemap.source` itself or one of its `alternates`) — throws on
 * any failure so the caller's alternates walk can fall through.
 */
async function resolveOneBasemapCandidate(
  source: Source,
  basemap: LayerObject,
  baseUrl: string | undefined,
  projection: string,
): Promise<Omit<BasemapResult, 'warnings'> & { warnings: string[] }> {
  const warnings: string[] = [];

  if (source.type !== 'maplibre-style') {
    const resolved = { ...source, href: resolveHref(source.href, baseUrl) } as Source;
    const built = await buildSourceLayer(resolved, { baseUrl, projection });
    warnings.push(...built.warnings);
    built.layer.set('cng-id', basemap.id);
    built.layer.set('cng-title', basemap.title ?? basemap.id);
    built.layer.set('cng-attribution', basemap.attribution);
    // Per spec, `tooltip` is the one interaction field honoured on the
    // basemap (`popup`, `highlight`, zoom bounds are ignored there); it
    // only means anything where the source delivers data.
    if (built.isData) {
      const { tooltip } = normalizePopupFields(basemap);
      if (tooltip) built.layer.set('cng-tooltip', tooltip);
    }
    // No label concept for a synthesized single-layer basemap: below- and
    // above-labels both simply mean "above this one layer".
    return { layers: [built.layer], labelSplitIndex: 1, warnings };
  }

  const styleUrl = resolveHref(source.href, baseUrl)!;
  const res = await fetch(styleUrl);
  if (!res.ok) throw new Error(`basemap: could not fetch maplibre-style at ${styleUrl} (${res.status})`);
  const styleDoc = await res.json();
  const glLayers: GlStyleLayerLite[] = styleDoc.layers ?? [];

  const group = new LayerGroup();
  await applyMapboxStyle(group, styleDoc, { styleUrl });
  const layers = group.getLayers().getArray().slice();
  const { tooltip } = normalizePopupFields(basemap);
  layers.forEach((l) => {
    l.set('cng-id', basemap.id);
    l.set('cng-title', basemap.title ?? basemap.id);
    l.set('cng-attribution', basemap.attribution);
    // `tooltip` is honoured on the basemap per spec; the style's vector
    // layers answer forEachFeatureAtPixel, so hover attributes work.
    if (tooltip) l.set('cng-tooltip', tooltip);
  });

  const { labelSplitIndex, placementDegraded } = labelSplit(glLayers, layers.length);
  return { layers, labelSplitIndex, placementDegraded, warnings };
}

/**
 * Where `below-labels` overlays go, given a basemap style's layers and the
 * number of OL layers `ol-mapbox-style` built from them.
 *
 * The seam is exact only when the label boundary *starts* a run and the
 * runs map one-to-one onto the OL layers: then "immediately before the
 * boundary" and "before this OL layer" are the same place. Otherwise this
 * is the spec's own third renderer family — "a renderer whose basemap
 * pipeline merges runs of style layers sharing a source (OpenLayers via
 * `ol-mapbox-style`: OpenFreeMap Liberty's 111 style layers collapse to 3
 * layers, run sizes 1/1/109, with the label boundary buried inside the
 * 109)" — which "MUST place every overlay above the whole basemap" and
 * "MUST NOT silently place overlays below the basemap's fills and lines".
 * So the split goes to the end of the basemap and a reason comes back for
 * every affected layer to be reported `approximated` with.
 */
export function labelSplit(
  glLayers: GlStyleLayerLite[],
  olLayerCount: number,
): { labelSplitIndex: number; placementDegraded?: string } {
  const boundaryLayer = findLabelBoundaryLayer(glLayers);
  if (!boundaryLayer) {
    // No labels at all: below and above coincide, which is not a
    // degradation — there is nothing the slot asked for that is lost.
    return { labelSplitIndex: olLayerCount };
  }

  const runs = groupIntoRuns(glLayers);
  const runIdx = runs.findIndex((run) => run.some((l) => l.id === boundaryLayer.id));
  if (runIdx >= 0 && runs.length === olLayerCount && runs[runIdx][0].id === boundaryLayer.id) {
    return { labelSplitIndex: runIdx };
  }

  const position =
    runIdx >= 0
      ? `inside the run of ${runs[runIdx].length} style layer(s) ol-mapbox-style merged into one`
      : 'in no run this client could locate';
  return {
    labelSplitIndex: olLayerCount,
    placementDegraded: `the "below-labels" slot could not be honoured: ol-mapbox-style merged this basemap's ${glLayers.length} style layers into ${olLayerCount} OpenLayers layer(s), leaving the label boundary ("${boundaryLayer.id}") ${position}, so there is no seam to insert before. The layer is drawn above the whole basemap instead of below its labels.`,
  };
}

/**
 * Resolve the basemap, per "Alternate deliveries": try `basemap.source`
 * first, then each of its `alternates` in order, using the first one that
 * builds successfully (e.g. an unreachable `maplibre-style` falling back
 * to a plain `xyz` raster alternate).
 */
export async function resolveBasemap(
  basemap: LayerObject | undefined,
  baseUrl: string | undefined,
  projection: string,
): Promise<BasemapResult> {
  if (!basemap) return { layers: [], labelSplitIndex: 0, warnings: [] };

  const canonical = basemap.source;
  const walk = orderFastTilesFirst(
    [basemap.source, ...(basemap.source.alternates ?? [])],
    (s) => ({ ...s, href: resolveHref(s.href, baseUrl) }) as Source,
  );
  const candidates = walk.candidates;
  const errors: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    try {
      const result = await resolveOneBasemapCandidate(candidate, basemap, baseUrl, projection);
      // See the matching comment in sources/index.ts's
      // buildSourceLayerWithAlternates: a successful fallback is still
      // worth surfacing as a warning, not just a silent save.
      if (i > 0) {
        const label = candidate === canonical ? `canonical ${candidate.type} delivery` : `alternate #${i} (${candidate.type})`;
        result.warnings = [
          `basemap: used ${label} after ${i} earlier candidate(s) failed: ${errors.join('; ')}`,
          ...result.warnings,
        ];
      } else if (walk.note) {
        result.warnings = [`basemap: ${walk.note}`, ...result.warnings];
      }
      return result;
    } catch (err) {
      errors.push(`${candidate.type}: ${(err as Error).message}`);
    }
  }
  throw new Error(`basemap: no usable source or alternate (tried ${candidates.length}): ${errors.join('; ')}`);
}
