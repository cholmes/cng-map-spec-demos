import type BaseLayer from 'ol/layer/Base.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import { applyStyle } from 'ol-mapbox-style';
import { Style, Fill, Stroke, Circle as CircleStyle } from 'ol/style.js';
import type { FeatureLike } from 'ol/Feature.js';
import type { LayerObject, StyleObject } from './types.js';
import { resolveHref } from './resolve.js';

interface MinimalGlStyleLayer {
  id: string;
  source?: string;
  'source-layer'?: string;
  type?: string;
  [key: string]: unknown;
}

interface MinimalGlStyleDoc {
  version?: number;
  layers?: MinimalGlStyleLayer[];
  sprite?: string;
  glyphs?: string;
  'font-faces'?: unknown[];
}

/**
 * Resolve a Style Object per the spec's "Style Object" rules: fetch
 * `href` if given, take inline `layers`, and patch — an inline layer whose
 * `id` matches a referenced style layer's `id` replaces it in place; other
 * inline layers are appended after the referenced ones.
 *
 * Only `layers`, `sprite`, `glyphs` and `font-faces` are read from a
 * referenced document (the Layer Style profile's four keys); `sources`,
 * `center`, `zoom`, etc. are ignored even if present, per spec.
 */
export async function resolveStyleLayers(
  style: StyleObject | undefined,
  baseUrl: string | undefined,
): Promise<{ layers: MinimalGlStyleLayer[]; sprite?: string; glyphs?: string; fontFaces?: unknown[] }> {
  if (!style) return { layers: [] };

  let referenced: MinimalGlStyleLayer[] = [];
  let sprite: string | undefined;
  let glyphs: string | undefined;
  let fontFaces: unknown[] | undefined;
  let styleDocUrl: string | undefined;

  if (style.href) {
    styleDocUrl = resolveHref(style.href, baseUrl);
    const res = await fetch(styleDocUrl!);
    if (!res.ok) throw new Error(`style.href: could not fetch ${styleDocUrl} (${res.status})`);
    const doc = (await res.json()) as MinimalGlStyleDoc;
    referenced = doc.layers ?? [];
    sprite = doc.sprite ? resolveHref(doc.sprite, styleDocUrl) : undefined;
    glyphs = doc.glyphs; // template URL, resolved relative to styleDocUrl's origin by consumers if relative
    if (glyphs) glyphs = resolveHref(glyphs, styleDocUrl);
    fontFaces = doc['font-faces'];
  }

  const inline = (style.layers ?? []) as MinimalGlStyleLayer[];
  const merged = [...referenced];
  const byId = new Map(merged.map((l, i) => [l.id, i]));
  const appended: MinimalGlStyleLayer[] = [];
  for (const layer of inline) {
    const idx = layer.id !== undefined ? byId.get(layer.id) : undefined;
    if (idx !== undefined) {
      merged[idx] = layer;
    } else {
      appended.push(layer);
    }
  }

  return { layers: [...merged, ...appended], sprite, glyphs, fontFaces };
}

/**
 * A minimal default portrayal for a data source with no `style`, picked by
 * geometry type — the spec requires *some* default, but does not define
 * one; this mirrors common cartographic defaults (translucent blue fill,
 * blue line, blue dot) rather than attempting to match any one renderer's
 * built-in default.
 */
function defaultStyleFunction(): (feature: FeatureLike) => Style | Style[] {
  const fillStyle = new Style({
    fill: new Fill({ color: 'rgba(51, 136, 255, 0.35)' }),
    stroke: new Stroke({ color: '#3388ff', width: 1.5 }),
  });
  const lineStyle = new Style({ stroke: new Stroke({ color: '#3388ff', width: 2 }) });
  const pointStyle = new Style({
    image: new CircleStyle({
      radius: 5,
      fill: new Fill({ color: '#3388ff' }),
      stroke: new Stroke({ color: '#ffffff', width: 1 }),
    }),
  });
  return (feature: FeatureLike) => {
    const type = feature.getGeometry()?.getType();
    switch (type) {
      case 'Point':
      case 'MultiPoint':
        return pointStyle;
      case 'LineString':
      case 'MultiLineString':
        return lineStyle;
      default:
        return fillStyle;
    }
  };
}

/**
 * Apply a Layer Object's `style` (or a default portrayal) to an OL layer
 * that already holds the layer's own source — the spec's "source
 * substitution" merge rule: a style layer's declared `source` is ignored
 * and replaced by the Layer Object's actual source. We implement this by
 * rewriting every resolved style layer's `source` to the constant `"data"`
 * (the Layer Style profile's reserved name) regardless of what the
 * document or referenced stylesheet wrote there, then handing OL a
 * synthetic one-source style document whose `sources.data.type` matches
 * the layer's actual OL source class (`vector` for `VectorTileLayer`,
 * `geojson` for `VectorLayer`) — satisfying `ol-mapbox-style`'s own
 * "layers must reference one vector/geojson source" contract for
 * `applyStyle()`/`stylefunction()`.
 *
 * Per the **Ids** merge rule, every layer id is namespaced
 * `<layer.id>:<style-layer.id>` (`id` is the Layer Object's own id). This
 * matters less for OL than for a single shared MapLibre GL map (each
 * Layer Object here gets its own independent `ol` layer and style
 * function — there's no single flat style-layer array to collide ids in),
 * but it's cheap to do and keeps ids legible when debugging.
 *
 * **Binding rule** for named-layer (vector tile) sources: style layers
 * are restricted to `sourceLayers` when known (the source's own
 * `source_layers` field, or a TileJSON's `vector_layers`); when unknown,
 * every resolved style layer is passed through unfiltered — the spec's
 * "tested against the data itself" ideal would need a decoded tile, which
 * we don't fetch just to compute a style filter.
 */
export async function applyLayerStyle(
  olLayer: BaseLayer,
  layerObject: LayerObject,
  baseUrl: string | undefined,
  sourceLayers: string[] | undefined,
): Promise<string[]> {
  const warnings: string[] = [];
  const isVectorTile = olLayer instanceof VectorTileLayer;

  const { layers, sprite, glyphs } = await resolveStyleLayers(layerObject.style, baseUrl);

  let namedLayers = layers;
  if (sourceLayers?.length) {
    namedLayers = layers.filter((l) => !l['source-layer'] || sourceLayers.includes(l['source-layer'] as string));
  }

  const namespaced: MinimalGlStyleLayer[] = namedLayers.map((l) => ({
    ...l,
    id: `${layerObject.id}:${l.id}`,
    source: 'data',
  }));

  if (namespaced.length === 0) {
    const vectorOrTileLayer = olLayer as unknown as { setStyle: (s: unknown) => void };
    vectorOrTileLayer.setStyle(defaultStyleFunction());
    return warnings;
  }

  const glStyle = {
    version: 8,
    sources: { data: { type: isVectorTile ? 'vector' : 'geojson' } },
    sprite,
    glyphs,
    layers: namespaced,
  };

  await applyStyle(olLayer as never, glStyle as never, {
    source: 'data',
    updateSource: false,
  });

  return warnings;
}
