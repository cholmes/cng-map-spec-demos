import type BaseLayer from 'ol/layer/Base.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import { applyStyle } from 'ol-mapbox-style';
import { Style, Fill, Stroke, Circle as CircleStyle } from 'ol/style.js';
import type { FeatureLike } from 'ol/Feature.js';
import type { LayerObject, StyleObject } from './types.js';
import { resolveHref } from './resolve.js';
import { SourceBuildError } from './sources/common.js';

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
 * RFC 7396 JSON Merge Patch: objects merge recursively, a `null` member
 * deletes the member it names, and everything else (arrays, scalars)
 * replaces.
 */
export function mergePatch<T>(target: T, patch: unknown): T {
  if (!isPlainObject(patch)) return patch as T;
  const out: Record<string, unknown> = isPlainObject(target) ? { ...(target as Record<string, unknown>) } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve a Style Object per the spec's "Style Object" rules: fetch
 * `href` if given, take inline `layers`, and patch.
 *
 * **The patch is an RFC 7396 JSON Merge Patch, with one exception:
 * `layers` merges by each layer's `id`, and an override layer whose `id`
 * the referenced style does not contain is ignored.** So an inline layer
 * merges into the referenced layer of the same id property by property
 * (`{"id": "roads", "paint": {"line-color": "#f00"}}` changes the colour
 * and keeps every other paint and layout property the publisher wrote),
 * an explicit `null` member deletes the member it names, and an inline
 * layer naming an id the style lacks is dropped rather than appended —
 * "an override is a statement about something that exists". 0.1.0's
 * replace-and-append rule is revoked, and this is what revoked it.
 *
 * With no `href`, the inline `layers` *are* the style, so every one of
 * them is kept: there is nothing for them to be an override of.
 *
 * Only `layers`, `sprite`, `glyphs` and `font-faces` are read from a
 * referenced document (the Layer Style profile's four keys); `sources`,
 * `center`, `zoom`, etc. are ignored even if present, per spec.
 */
export async function resolveStyleLayers(
  style: StyleObject | undefined,
  baseUrl: string | undefined,
): Promise<{ layers: MinimalGlStyleLayer[]; sprite?: string; glyphs?: string; fontFaces?: unknown[]; warnings: string[] }> {
  const warnings: string[] = [];
  if (!style) return { layers: [], warnings };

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
  if (!style.href) {
    // Inline-only: the layers are the style, not overrides of one.
    return { layers: inline, sprite, glyphs, fontFaces, warnings };
  }

  const merged = [...referenced];
  const byId = new Map(merged.map((l, i) => [l.id, i]));
  for (const layer of inline) {
    const idx = layer.id !== undefined ? byId.get(layer.id) : undefined;
    if (idx === undefined) {
      warnings.push(
        `style override layer "${layer.id}" names an id the referenced style (${styleDocUrl}) does not contain; per spec the override is ignored, not appended.`,
      );
      continue;
    }
    merged[idx] = mergePatch(merged[idx], layer);
  }

  return { layers: merged, sprite, glyphs, fontFaces, warnings };
}

/**
 * The spec's **normative** default portrayal, translated to OL styles:
 * `examples/default-portrayal.style.json` — "a Layer Style profile
 * document with a fill, a line and a circle layer keyed on geometry type,
 * in neutral colours", which clients rendering a feature source with no
 * `style` MUST draw "up to their own translation loss".
 *
 * The values, verbatim from that document: fill `#4a6f8a` at
 * `fill-opacity` 0.35; the polygon outline `line-color` `#2c4557`,
 * `line-width` 1; lines `#2c4557` at width 1.5 (round cap/join); points a
 * `#4a6f8a` circle of radius 4 with a `#ffffff` stroke of width 1.
 *
 * The one translation: the document's polygon fill and polygon outline are
 * two style layers, which OL draws as the `fill` and `stroke` of a single
 * `Style` — same pixels, one object.
 */
export const DEFAULT_PORTRAYAL = {
  fillColor: '#4a6f8a',
  fillOpacity: 0.35,
  outlineColor: '#2c4557',
  outlineWidth: 1,
  lineColor: '#2c4557',
  lineWidth: 1.5,
  circleColor: '#4a6f8a',
  circleRadius: 4,
  circleStrokeColor: '#ffffff',
  circleStrokeWidth: 1,
} as const;

/**
 * The same normative default portrayal as MapLibre style layers, for a
 * tiled vector source whose `source_layers` name what to draw. These are
 * `examples/default-portrayal.style.json`'s four layers verbatim, with
 * `source-layer` filled in.
 */
export function defaultPortrayalGlLayers(sourceLayer: string): MinimalGlStyleLayer[] {
  const common = { source: 'data', 'source-layer': sourceLayer };
  return [
    {
      ...common,
      id: `default-fill:${sourceLayer}`,
      type: 'fill',
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'fill-color': DEFAULT_PORTRAYAL.fillColor, 'fill-opacity': DEFAULT_PORTRAYAL.fillOpacity },
    },
    {
      ...common,
      id: `default-fill-outline:${sourceLayer}`,
      type: 'line',
      filter: ['==', ['geometry-type'], 'Polygon'],
      layout: { 'line-join': 'round' },
      paint: { 'line-color': DEFAULT_PORTRAYAL.outlineColor, 'line-width': DEFAULT_PORTRAYAL.outlineWidth },
    },
    {
      ...common,
      id: `default-line:${sourceLayer}`,
      type: 'line',
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': DEFAULT_PORTRAYAL.lineColor, 'line-width': DEFAULT_PORTRAYAL.lineWidth },
    },
    {
      ...common,
      id: `default-circle:${sourceLayer}`,
      type: 'circle',
      filter: ['==', ['geometry-type'], 'Point'],
      paint: {
        'circle-color': DEFAULT_PORTRAYAL.circleColor,
        'circle-radius': DEFAULT_PORTRAYAL.circleRadius,
        'circle-stroke-color': DEFAULT_PORTRAYAL.circleStrokeColor,
        'circle-stroke-width': DEFAULT_PORTRAYAL.circleStrokeWidth,
      },
    },
  ];
}

/**
 * Build the one-source style document handed to `ol-mapbox-style`: every
 * style layer's id namespaced `<layer.id>:<style-layer.id>` and its
 * `source` rewritten to the reserved `data` (the spec's source
 * substitution), around a single synthetic source matching the OL layer's
 * class.
 *
 * `sprite`, `glyphs` and **`font-faces`** travel with it. `font-faces` is
 * read off a referenced Layer Style document — one of the profile's own
 * optional keys — and dropping it renders a stylesheet's labels in a
 * different font than the publisher shipped, silently.
 */
export function synthesizeGlStyle(
  layerId: string,
  styleLayers: MinimalGlStyleLayer[],
  isVectorTile: boolean,
  extras: { sprite?: string; glyphs?: string; fontFaces?: unknown[] } = {},
): MinimalGlStyleDoc & { sources: Record<string, unknown> } {
  return {
    version: 8,
    sources: { data: { type: isVectorTile ? 'vector' : 'geojson' } },
    sprite: extras.sprite,
    glyphs: extras.glyphs,
    ...(extras.fontFaces ? { 'font-faces': extras.fontFaces } : {}),
    layers: styleLayers.map((l) => ({ ...l, id: `${layerId}:${l.id}`, source: 'data' })),
  };
}

function defaultStyleFunction(): (feature: FeatureLike) => Style | Style[] {
  const fillStyle = new Style({
    fill: new Fill({ color: 'rgba(74, 111, 138, 0.35)' }), // #4a6f8a @ fill-opacity 0.35
    stroke: new Stroke({ color: DEFAULT_PORTRAYAL.outlineColor, width: DEFAULT_PORTRAYAL.outlineWidth }),
  });
  const lineStyle = new Style({
    stroke: new Stroke({
      color: DEFAULT_PORTRAYAL.lineColor,
      width: DEFAULT_PORTRAYAL.lineWidth,
      lineCap: 'round',
      lineJoin: 'round',
    }),
  });
  const pointStyle = new Style({
    image: new CircleStyle({
      radius: DEFAULT_PORTRAYAL.circleRadius,
      fill: new Fill({ color: DEFAULT_PORTRAYAL.circleColor }),
      stroke: new Stroke({ color: DEFAULT_PORTRAYAL.circleStrokeColor, width: DEFAULT_PORTRAYAL.circleStrokeWidth }),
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
 *
 * **A style layer naming no `source-layer` at all is kept**, even under a
 * `source_layers` restriction: "the restriction says which of the data's
 * layers are in play, not that a style layer must name one", and an
 * unbound layer is the one that loses the map. Where the restriction does
 * leave some layers unbound, how many is reported — so "a reader who sees
 * less than they expected learns it was `source_layers` and not the
 * style".
 *
 * **No style**: a *feature* source (`geojson`, `flatgeobuf`,
 * `geoparquet`) gets the normative geometry-keyed default portrayal; a
 * *tiled vector* source with no `source_layers` gets nothing, because
 * "the document never names the layers inside the archive, so a client
 * cannot write even a geometry-keyed style" — the spec's answer is to
 * report the layer `skipped` with that as the reason, which this does by
 * throwing a `skipped` `SourceBuildError`. With `source_layers` given,
 * the default portrayal is applied to each named layer.
 */
export async function applyLayerStyle(
  olLayer: BaseLayer,
  layerObject: LayerObject,
  baseUrl: string | undefined,
  sourceLayers: string[] | undefined,
): Promise<string[]> {
  const isVectorTile = olLayer instanceof VectorTileLayer;

  const { layers, sprite, glyphs, fontFaces, warnings } = await resolveStyleLayers(layerObject.style, baseUrl);
  const hasAuthoredStyle = layers.length > 0;

  let namedLayers = layers;
  if (sourceLayers?.length) {
    namedLayers = layers.filter((l) => !l['source-layer'] || sourceLayers.includes(l['source-layer'] as string));
    // "Clients SHOULD report how many of the stylesheet's layers the
    // restriction left unbound, so a reader who sees less than they
    // expected learns it was `source_layers` and not the style." Only when
    // some were: a restriction that binds everything is not news.
    const unbound = layers.length - namedLayers.length;
    if (unbound > 0 && namedLayers.length > 0) {
      warnings.push(
        `layer "${layerObject.id}": approximated — "source_layers" left ${unbound} of the stylesheet's ${layers.length} style layer(s) unbound (the source offers ${sourceLayers.join(', ')}), so less is drawn than the style describes; the restriction, not the style, is why.`,
      );
    }
  }

  if (namedLayers.length === 0) {
    if (hasAuthoredStyle) {
      // A style *was* given and `source_layers` filtered every layer of it
      // out. Substituting a default here would draw something the document
      // does not describe and call it the document; the honest report is
      // that this layer's stylesheet binds to no source-layer it may use.
      warnings.push(
        `layer "${layerObject.id}": approximated — none of the style's ${layers.length} style layer(s) bind to a source-layer this source offers (${sourceLayers!.join(', ')}), so nothing is drawn. The default portrayal is NOT substituted: a style was authored.`,
      );
      return warnings;
    }
    if (isVectorTile && !sourceLayers?.length) {
      throw new SourceBuildError(
        `tiled vector source with no "style" and no "source_layers": the document never names the layers inside the archive, so no portrayal — not even a geometry-keyed default — can be written for it`,
        'skipped',
      );
    }
    if (isVectorTile) {
      // `source_layers` given, no style: "apply the default portrayal to
      // each named layer" — as real style layers, since a vector tile
      // layer's style function has no geometry-keyed shortcut that knows
      // which source-layer a feature came from.
      namedLayers = sourceLayers!.flatMap((sourceLayer) => defaultPortrayalGlLayers(sourceLayer));
    } else {
      const vectorOrTileLayer = olLayer as unknown as { setStyle: (s: unknown) => void };
      vectorOrTileLayer.setStyle(defaultStyleFunction());
      return warnings;
    }
  }

  const glStyle = synthesizeGlStyle(layerObject.id, namedLayers, isVectorTile, { sprite, glyphs, fontFaces });

  await applyStyle(olLayer as never, glStyle as never, {
    source: 'data',
    updateSource: false,
  });

  return warnings;
}
