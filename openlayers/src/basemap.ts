import LayerGroup from 'ol/layer/Group.js';
import type BaseLayer from 'ol/layer/Base.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import { apply as applyMapboxStyle, applyStyle } from 'ol-mapbox-style';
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

/**
 * How to cut one merged OL layer in two at the label boundary: the OL
 * layer at `olLayerIndex` keeps `belowIds` (the style layers below the
 * boundary) and a new layer sharing its source takes `labelIds` (the
 * boundary and everything above it in the same run). All ids in one run
 * share one style source, which is exactly what `applyStyle` requires.
 */
export interface LabelSplitPlan {
  olLayerIndex: number;
  belowIds: string[];
  labelIds: string[];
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
 * builds **one OL layer per consecutive run of style layers sharing a
 * `source`** (not per style layer), so the label boundary usually lands
 * *inside* one merged OL layer (OpenFreeMap Liberty: 71 style layers →
 * 2 OL layers, the boundary buried in the 70-layer run). When `labelSplit`
 * can locate that layer it hands back a `LabelSplitPlan` and the merged
 * layer is cut in two at the boundary — the original keeps the below-run
 * style layers, a new `VectorTileLayer` sharing the same source takes the
 * boundary and everything above it — making the seam exact, so
 * `below-labels` overlays really go below the basemap's labels. This is a
 * true split of the rendered style, never a splice at a wrong boundary,
 * which the spec forbids ("disappears under buildings and casings, which
 * is worse than ignoring the field").
 *
 * **Degraded placement.** Only when the boundary cannot be located against
 * the OL layers `apply()` built (runs don't map one-to-one), or the split
 * itself fails (the merged layer isn't a vector-tile layer, restyle
 * rejects), does `labelSplitIndex` fall back to `layers.length` (every
 * overlay above the whole basemap) with `placementDegraded` set, which
 * `applyMapDocument` reports as `approximated` once per affected
 * `below-labels` layer.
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

  let { labelSplitIndex, placementDegraded, split } = labelSplit(glLayers, layers.length);
  if (split) {
    // The boundary is buried inside one merged OL layer: split that layer
    // in two at the boundary so the seam becomes exact (see labelSplit's
    // doc comment). If the split cannot be performed, fall back to the
    // degraded placement already computed.
    try {
      const labelLayer = await splitMergedLayerAtBoundary(layers[split.olLayerIndex], styleDoc, styleUrl, split);
      layers.splice(split.olLayerIndex + 1, 0, labelLayer);
      labelSplitIndex = split.olLayerIndex + 1;
      placementDegraded = undefined;
      labelLayer.set('cng-id', basemap.id);
      labelLayer.set('cng-title', basemap.title ?? basemap.id);
      labelLayer.set('cng-attribution', basemap.attribution);
      if (tooltip) labelLayer.set('cng-tooltip', tooltip);
    } catch (err) {
      placementDegraded = `the "below-labels" slot could not be honoured: splitting the basemap at its label boundary failed (${(err as Error).message}). ${placementDegraded}`;
    }
  }
  return { layers, labelSplitIndex, placementDegraded, warnings };
}

/**
 * Split one merged OL layer in two at the label boundary: the original
 * layer keeps the style layers below the boundary, and a new
 * `VectorTileLayer` **sharing the same source** (one tile pipeline, no
 * second fetch) takes the boundary and everything above it. Both halves
 * are restyled through `ol-mapbox-style`'s `applyStyle` with an explicit
 * `layers` list and `updateSource: false`, which also rewrites each
 * layer's `mapbox-layers` property so `updateMapboxLayer`-style tooling
 * keeps working. The label half inherits the original's declutter group
 * and resolution bounds, so its symbols still declutter exactly as they
 * did inside the merged layer.
 */
async function splitMergedLayerAtBoundary(
  merged: BaseLayer,
  styleDoc: unknown,
  styleUrl: string,
  split: LabelSplitPlan,
): Promise<VectorTileLayer> {
  if (!(merged instanceof VectorTileLayer)) {
    throw new Error(`the merged layer carrying the boundary is not a vector-tile layer`);
  }
  const labelLayer = new VectorTileLayer({
    source: merged.getSource() ?? undefined,
    declutter: merged.getDeclutter(),
    minResolution: merged.getMinResolution(),
    maxResolution: merged.getMaxResolution(),
  });
  await Promise.all([
    applyStyle(merged, styleDoc, { layers: split.belowIds, updateSource: false, styleUrl }),
    applyStyle(labelLayer, styleDoc, { layers: split.labelIds, updateSource: false, styleUrl }),
  ]);
  return labelLayer;
}

/**
 * Where `below-labels` overlays go, given a basemap style's layers and the
 * number of OL layers `ol-mapbox-style` built from them.
 *
 * The seam is already exact when the label boundary *starts* a run and the
 * runs map one-to-one onto the OL layers: then "immediately before the
 * boundary" and "before this OL layer" are the same place. When instead the
 * boundary is buried inside a merged run (the spec's third renderer family:
 * "a renderer whose basemap pipeline merges runs of style layers sharing a
 * source", OpenFreeMap Liberty's shape) but the runs still map one-to-one
 * onto the OL layers, the answer is a `split` plan: cut that one OL layer
 * in two at the boundary (see `splitMergedLayerAtBoundary`), after which
 * the seam is exact too. `labelSplitIndex`/`placementDegraded` in that
 * return are the **fallback** if the caller cannot carry the plan out.
 * Only when the boundary cannot be located against the OL layers at all is
 * the answer purely degraded: every overlay above the whole basemap
 * (never "below the basemap's fills and lines", which the spec forbids),
 * with a reason to report `approximated` per affected layer.
 */
export function labelSplit(
  glLayers: GlStyleLayerLite[],
  olLayerCount: number,
): { labelSplitIndex: number; placementDegraded?: string; split?: LabelSplitPlan } {
  const boundaryLayer = findLabelBoundaryLayer(glLayers);
  if (!boundaryLayer) {
    // No labels at all: below and above coincide, which is not a
    // degradation — there is nothing the slot asked for that is lost.
    return { labelSplitIndex: olLayerCount };
  }

  const runs = groupIntoRuns(glLayers);
  const runIdx = runs.findIndex((run) => run.some((l) => l.id === boundaryLayer.id));
  if (runIdx >= 0 && runs.length === olLayerCount) {
    if (runs[runIdx][0].id === boundaryLayer.id) {
      return { labelSplitIndex: runIdx };
    }
    // The boundary is buried inside one merged OL layer, but the runs map
    // one-to-one onto the OL layers, so we know exactly which layer to cut
    // and where: hand the caller a plan (plus the degraded report to fall
    // back on if carrying it out fails).
    const at = runs[runIdx].findIndex((l) => l.id === boundaryLayer.id);
    return {
      labelSplitIndex: olLayerCount,
      placementDegraded: degradedReason(glLayers, olLayerCount, boundaryLayer.id, runs[runIdx].length),
      split: {
        olLayerIndex: runIdx,
        belowIds: runs[runIdx].slice(0, at).map((l) => l.id),
        labelIds: runs[runIdx].slice(at).map((l) => l.id),
      },
    };
  }

  return {
    labelSplitIndex: olLayerCount,
    placementDegraded: degradedReason(glLayers, olLayerCount, boundaryLayer.id, undefined),
  };
}

/** Where `below-labels` overlays could not go, said once, precisely. */
function degradedReason(
  glLayers: GlStyleLayerLite[],
  olLayerCount: number,
  boundaryId: string,
  mergedRunSize: number | undefined,
): string {
  const position =
    mergedRunSize !== undefined
      ? `inside the run of ${mergedRunSize} style layer(s) ol-mapbox-style merged into one`
      : 'in no run this client could locate';
  return `the "below-labels" slot could not be honoured: ol-mapbox-style merged this basemap's ${glLayers.length} style layers into ${olLayerCount} OpenLayers layer(s), leaving the label boundary ("${boundaryId}") ${position}, so there is no seam to insert before. The layer is drawn above the whole basemap instead of below its labels.`;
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
