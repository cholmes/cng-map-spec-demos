// The renderer that draws a Cloud-Native Map Layer Object.
//
// It is installed into @cngeo/maplibre's LayerManager under the `geojson`
// kind, which is a deliberate trick worth stating: `registerLayerRenderer`
// takes any kind string, but `LayerManager.add()` refuses a spec whose `kind`
// is not in @cngeo/spec's frozen `RENDERABLE_KINDS`, so a client cannot add a
// kind of its own — it can only REPLACE a built-in. `geojson` is the one whose
// validation accepts a source with no URL (`{ data }` is enough), so the real
// Layer Object rides along under a key in `source.cng` and this renderer
// dispatches on it. The payload is passed by KEY, not by value, because
// `validateLayerSpec` structuredClones `source` and a payload holds a
// callback — the same reason @cngeo's own iceberg renderer keeps a registry.
//
// Everything the manager is good at — one ordered stack, `moveLayer` ordering
// against an anchor, visibility, opacity, attribution, the shared deck.gl
// overlay for COGs — then works for every source type in the spec.

import { opacityPaint, planStyle, type LayerRenderer, type RendererContext } from '@cngeo/maplibre';
import {
  bindStyleLayers,
  defaultPortrayal,
  mergeStyle,
  resolveStyle,
  type Layer,
  type StyleLayer,
  type Unknown,
} from '@cng-map-remix/map-doc';
import { resolveSource, sourceIdFor, type ResolvedSource } from './sources.ts';

/** Payloads the engine has registered, keyed by what rides in `source.cng`. */
const PAYLOADS = new Map<string, CngPayload>();

/** Register a payload for a layer; returns the key to put in `source.cng`. */
export function providePayload(key: string, payload: CngPayload): string {
  PAYLOADS.set(key, payload);
  return key;
}

export function revokePayload(key: string): void {
  PAYLOADS.delete(key);
}

/** What the engine registers for `LayerSpec.source.cng` to point at. */
export interface CngPayload {
  layer: Layer;
  /** The stylesheet at `layer.style.href`, already fetched by the engine. */
  styleDoc?: Unknown;
  styleUrl?: string;
  /** Set when the document's sprite set needs this layer's icons namespaced. */
  spriteId?: string;
  onResolved?: (resolved: { bbox?: [number, number, number, number]; featureCount?: number; styleLayers: StyleLayer[] }) => void;
}

interface Plan {
  sources: Record<string, Record<string, unknown>>;
  /** Bottom-first, as added. */
  layers: StyleLayer[];
  /** The layer definitions as the style gave them, which opacity scales from. */
  base: Map<string, StyleLayer>;
}

// --- `highlight` -----------------------------------------------------------
//
// The Layer's `highlight: true` asks the client to indicate the feature under
// the cursor. This client does it with MapLibre `feature-state`: the engine
// moves a `hover` flag between features, and these companion style layers —
// one per distinct source/source-layer/geometry the layer draws — light up
// only where the flag is set. Stable feature ids are what make it reliable;
// sources without them either get session-generated ids (client-built geojson,
// reported approximated by sources.ts) or no highlight (tiles whose features
// carry no id, reported approximated by the engine).

const HIGHLIGHT_ID_MARK = ':cng-highlight:';
const HIGHLIGHT_COLOR = '#00a2ff';
const hoverOn = ['boolean', ['feature-state', 'hover'], false];
const whenHovered = (on: unknown, off: unknown = 0): unknown => ['case', hoverOn, on, off];

export const isHighlightLayerId = (id: string): boolean => id.includes(HIGHLIGHT_ID_MARK);

function highlightLayers(layerId: string, layers: StyleLayer[]): StyleLayer[] {
  const out: StyleLayer[] = [];
  const seen = new Set<string>();
  for (const layer of layers) {
    const type = layer['type'];
    if (type !== 'fill' && type !== 'line' && type !== 'circle' && type !== 'symbol') continue;
    const shape = type === 'circle' || type === 'symbol' ? 'point' : 'outline';
    const key = `${String(layer['source'])}|${String(layer['source-layer'] ?? '')}|${shape}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const base: Unknown = {
      source: layer['source'],
      ...(layer['source-layer'] !== undefined ? { 'source-layer': layer['source-layer'] } : {}),
      ...(layer['filter'] !== undefined ? { filter: layer['filter'] } : {}),
      ...(layer['minzoom'] !== undefined ? { minzoom: layer['minzoom'] } : {}),
      ...(layer['maxzoom'] !== undefined ? { maxzoom: layer['maxzoom'] } : {}),
    };
    const id = `${layerId}${HIGHLIGHT_ID_MARK}${out.length}`;
    if (shape === 'point') {
      out.push({
        id,
        type: 'circle',
        ...base,
        paint: {
          'circle-radius': 9,
          'circle-color': 'rgba(0, 0, 0, 0)',
          'circle-stroke-color': HIGHLIGHT_COLOR,
          'circle-stroke-width': whenHovered(2.5),
        },
      } as StyleLayer);
    } else {
      out.push({
        id,
        type: 'line',
        ...base,
        paint: {
          'line-color': HIGHLIGHT_COLOR,
          'line-width': 3,
          'line-opacity': whenHovered(0.9),
        },
      } as StyleLayer);
    }
  }
  return out;
}

function rasterPlan(layer: Layer, sourceId: string, def: Record<string, unknown>): Plan {
  const id = `${layer.id}:raster`;
  const style: StyleLayer = {
    id,
    type: 'raster',
    source: sourceId,
    paint: { 'raster-opacity': 1 },
    ...(layer.minzoom !== undefined ? { minzoom: layer.minzoom } : {}),
    ...(layer.maxzoom !== undefined ? { maxzoom: layer.maxzoom } : {}),
  };
  return { sources: { [sourceId]: def }, layers: [style], base: new Map([[id, style]]) };
}

function stylePlan(resolved: ResolvedSource, slug: string): Plan {
  // A `maplibre-style` overlay is the one case the spec renders whole: keep
  // its own sources, which is exactly what @cngeo's planStyle does.
  const planned = planStyle({ slug, styleJson: resolved.styleDoc, styleUrl: resolved.styleUrl ?? '' });
  const layers = planned.layers as StyleLayer[];
  return {
    sources: planned.sources as Record<string, Record<string, unknown>>,
    layers,
    base: new Map(layers.map((l) => [l.id, l])),
  };
}

function dataPlan(payload: CngPayload, resolved: ResolvedSource, sourceId: string): { plan: Plan; notes: string[]; styleLayers: StyleLayer[] } {
  const { layer } = payload;
  const notes: string[] = [];

  const resolvedStyle = resolveStyle(layer.style, payload.styleDoc, payload.styleUrl);
  notes.push(...resolvedStyle.notes);

  let styleLayers = resolvedStyle.layers;
  if (!styleLayers.length) {
    // "Clients rendering a feature source with no `style` MUST draw it as
    // [examples/default-portrayal.style.json] describes" — the same neutral
    // grey-blue for every layer, so two clients drawing the same style-less
    // layer draw the same thing. "With `source_layers` given, apply the
    // default portrayal to each named layer."
    const names = resolved.sourceLayers;
    styleLayers = names?.length ? names.flatMap((name) => defaultPortrayal(`${layer.id}-${name}`, name)) : defaultPortrayal(layer.id);
  }

  // Binding. A tiled source whose layer names cannot be discovered (an `xyz`
  // template, a TileJSON with no `vector_layers`) is given the names its own
  // style mentions, so nothing is dropped for want of a probe.
  const available =
    resolved.shape === 'features'
      ? undefined
      : resolved.sourceLayers === null || resolved.sourceLayers === undefined
        ? styleLayers.map((l) => (typeof l['source-layer'] === 'string' ? (l['source-layer'] as string) : '')).filter(Boolean)
        : resolved.sourceLayers;

  const bound = bindStyleLayers(styleLayers, {
    ...(available ? { availableSourceLayers: available } : {}),
    ...(Array.isArray(layer.source['source_layers']) ? { restrictTo: layer.source['source_layers'] as string[] } : {}),
  });
  for (const dropped of bound.dropped) notes.push(`Style layer "${dropped.id}" is not drawn: ${dropped.reason}.`);
  if (bound.restrictionUnbound > 0) {
    // "Clients SHOULD report how many of the stylesheet's layers the
    // restriction left unbound, so a reader who sees less than they expected
    // learns it was `source_layers` and not the style."
    notes.push(`source_layers left ${bound.restrictionUnbound} of the stylesheet's ${styleLayers.length} layers unbound.`);
  }
  if (!bound.layers.length && bound.dropped.length) {
    notes.push('No style layer binds to this source; nothing will be drawn.');
  }

  const merged = mergeStyle(layer, bound.layers, {
    sourceId,
    opacityPaint: (l, factor) => opacityPaint(l as { type?: string; paint?: Record<string, unknown> }, factor),
    ...(payload.spriteId ? { spriteId: payload.spriteId } : {}),
  });
  if (merged.unrewritableIcons.length) {
    notes.push(`Icon names built from expressions cannot be namespaced to this layer's sprite: ${merged.unrewritableIcons.join(', ')}.`);
  }

  return {
    plan: {
      sources: { [sourceId]: resolved.def as Record<string, unknown> },
      layers: merged.layers,
      base: new Map(merged.layers.map((l) => [l.id, l])),
    },
    notes,
    styleLayers: bound.layers,
  };
}

function addPlan(map: RendererContext['map'], plan: Plan, state: { visible: boolean; opacity: number }): void {
  for (const [id, def] of Object.entries(plan.sources)) {
    if (!map.getSource(id)) map.addSource(id, def as never);
  }
  for (const layer of plan.layers) {
    if (map.getLayer(layer.id)) continue;
    const base = plan.base.get(layer.id) ?? layer;
    map.addLayer({
      ...layer,
      // Highlight companions keep their own paint: it is feature-state gated,
      // and the hover indicator should read the same at any layer opacity.
      paint: { ...((layer['paint'] as Unknown) ?? {}), ...(state.opacity === 1 || isHighlightLayerId(layer.id) ? {} : opacityPaint(base as never, state.opacity)) },
      layout: { ...((layer['layout'] as Unknown) ?? {}), visibility: state.visible ? 'visible' : 'none' },
    } as never);
  }
}

function removePlan(map: RendererContext['map'], plan: Plan): void {
  for (const layer of plan.layers) if (map.getLayer(layer.id)) map.removeLayer(layer.id);
  for (const id of Object.keys(plan.sources)) if (map.getSource(id)) map.removeSource(id);
}

/** The renderer factory handed to LayerManager as `renderers.geojson`. */
export function cngMapRenderer(ctx: RendererContext): LayerRenderer {
  const payload = PAYLOADS.get(String(ctx.spec.source['cng']));
  if (!payload) throw new Error(`no Cloud-Native Map payload is registered for ${ctx.spec.id}`);
  const sourceId = sourceIdFor(payload.layer.id);
  let plan: Plan | null = null;

  return {
    async add(state) {
      if (!plan) {
        const resolved = await resolveSource(payload.layer, sourceId);
        let styleLayers: StyleLayer[] = [];
        if (resolved.shape === 'style') {
          plan = stylePlan(resolved, ctx.slug);
        } else if (resolved.shape === 'raster') {
          plan = rasterPlan(payload.layer, sourceId, resolved.def as Record<string, unknown>);
        } else {
          const built = dataPlan(payload, resolved, sourceId);
          plan = built.plan;
          styleLayers = built.styleLayers;
          resolved.notes.push(...built.notes);
          if (payload.layer.highlight === true) {
            plan.layers.push(...highlightLayers(payload.layer.id, plan.layers));
          }
        }
        if (payload.layer.highlight === true && (resolved.shape === 'raster' || resolved.shape === 'style')) {
          resolved.notes.push('Highlight is approximated: this delivery is rendered imagery, with no features to indicate.');
        }
        if (resolved.notes.length) ctx.note(resolved.notes.join(' '));
        payload.onResolved?.({
          ...(resolved.bbox ? { bbox: resolved.bbox } : {}),
          ...(resolved.featureCount !== undefined ? { featureCount: resolved.featureCount } : {}),
          styleLayers,
        });
      }
      addPlan(ctx.map, plan, state);
    },
    remove() {
      if (plan) removePlan(ctx.map, plan);
    },
    setVisible(visible) {
      if (!plan) return;
      for (const layer of plan.layers) {
        if (ctx.map.getLayer(layer.id)) ctx.map.setLayoutProperty(layer.id, 'visibility', visible ? 'visible' : 'none');
      }
    },
    setOpacity(opacity) {
      if (!plan) return;
      for (const layer of plan.layers) {
        if (isHighlightLayerId(layer.id) || !ctx.map.getLayer(layer.id)) continue;
        const base = plan.base.get(layer.id) ?? layer;
        for (const [prop, value] of Object.entries(opacityPaint(base as never, opacity))) {
          ctx.map.setPaintProperty(layer.id, prop, value as never);
        }
      }
    },
    styleLayerIds: () => (plan ? plan.layers.map((l) => l.id) : []),
  };
}
