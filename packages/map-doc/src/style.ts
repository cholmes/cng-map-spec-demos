// The spec's style resolution and merge rules, as pure functions.
//
// Four jobs, in the order the Rendering algorithm names them:
//
//   resolveStyle()   a referenced stylesheet + the layer's inline `layers`,
//                    combined by the PATCH rule, with only the four keys the
//                    spec says apply (`layers`, `sprite`, `glyphs`,
//                    `font-faces`) taken from the document.
//   bindStyleLayers()  the BINDING rules: which style layers draw this source.
//   mergeStyle()     the MERGE rules: namespaced ids, source substitution,
//                    sprite namespacing and icon rewriting.
//   mergeGlyphs()/mergeSprites()  the document-wide half of the same rules.
//
// Opacity scaling is delegated to @cngeo/maplibre's `opacityPaint` by the
// caller: it already knows how to multiply an expression without flattening
// it, which the spec requires ("where an opacity is itself an expression,
// clients wrap it in a multiplication").

import type { Layer, Style, StyleLayer, Unknown } from './types.ts';

/** The only keys of a referenced style document that apply. */
export const STYLE_DOC_KEYS = ['layers', 'sprite', 'glyphs', 'font-faces'] as const;

/** Keys of a referenced style document that are explicitly ignored. */
export const IGNORED_STYLE_DOC_KEYS = ['sources', 'center', 'zoom', 'bearing', 'pitch', 'projection', 'terrain', 'sky', 'light'] as const;

export interface SpriteRef {
  id: string;
  url: string;
}

export interface ResolvedStyle {
  /** Style layers after the patch rule, in draw order. */
  layers: StyleLayer[];
  /** The stylesheet's `glyphs`, made absolute against the stylesheet URL. */
  glyphs?: string;
  /** The stylesheet's `sprite`, made absolute. A string or MapLibre's multi-sprite array. */
  sprite?: string | SpriteRef[];
  /** `font-faces` entries, which merge across all stylesheets. */
  fontFaces?: unknown[];
  /** Things a reader should know (keys that were ignored, a patch that hit nothing). */
  notes: string[];
}

const isObject = (v: unknown): v is Unknown => typeof v === 'object' && v !== null && !Array.isArray(v);

function absolute(href: string, base: string | undefined): string {
  if (!base) return href;
  try {
    return new URL(href, base).toString().replace(/%7B/gi, '{').replace(/%7D/gi, '}');
  } catch {
    return href;
  }
}

/**
 * RFC 7396 JSON Merge Patch, as the Style Object's patch rule requires:
 * objects merge recursively, an explicit `null` member deletes the member it
 * names, and arrays and scalars replace outright (so a `filter` or a
 * `line-dasharray` an override states wins whole, rather than merging
 * index by index).
 */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return structuredClone(patch);
  const out: Unknown = isObject(target) ? { ...(structuredClone(target) as Unknown) } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

/**
 * Combine a fetched stylesheet with a layer's inline `layers`.
 *
 * The patch rule: "an RFC 7396 JSON Merge Patch, with one exception: `layers`
 * merges by each layer's `id`, and an override layer whose `id` the referenced
 * style does not contain is ignored." So an override changes one colour and
 * keeps every other property the publisher wrote, and one naming an id the
 * style lacks is dropped — "an override is a statement about something that
 * exists". With no `style.href` there is nothing to patch and the inline
 * layers ARE the style; all of them apply.
 *
 * @param style the Layer Object's style (href already fetched into styleDoc)
 * @param styleDoc the parsed stylesheet at `style.href`, if there is one
 * @param styleUrl the stylesheet's own URL, for resolving `sprite`/`glyphs`
 */
export function resolveStyle(style: Style | undefined, styleDoc?: Unknown, styleUrl?: string): ResolvedStyle {
  const notes: string[] = [];
  let referenced: StyleLayer[] = [];
  let glyphs: string | undefined;
  let sprite: string | SpriteRef[] | undefined;
  let fontFaces: unknown[] | undefined;

  if (styleDoc) {
    const ignored = IGNORED_STYLE_DOC_KEYS.filter((k) => styleDoc[k] !== undefined);
    if (ignored.length) notes.push(`Ignored from the referenced stylesheet: ${ignored.join(', ')}.`);
    if (Array.isArray(styleDoc['layers'])) {
      referenced = (styleDoc['layers'] as unknown[]).filter((l): l is StyleLayer => isObject(l) && typeof l['id'] === 'string');
      if (referenced.length !== (styleDoc['layers'] as unknown[]).length) notes.push('Some style layers had no id and were skipped.');
    } else {
      notes.push('The referenced stylesheet has no `layers` array.');
    }
    if (typeof styleDoc['glyphs'] === 'string') glyphs = absolute(styleDoc['glyphs'], styleUrl);
    const rawSprite = styleDoc['sprite'];
    if (typeof rawSprite === 'string') {
      sprite = absolute(rawSprite, styleUrl);
    } else if (Array.isArray(rawSprite)) {
      sprite = rawSprite
        .filter((s): s is SpriteRef => isObject(s) && typeof s['id'] === 'string' && typeof s['url'] === 'string')
        .map((s) => ({ id: s.id, url: absolute(s.url, styleUrl) }));
    }
    if (Array.isArray(styleDoc['font-faces'])) fontFaces = styleDoc['font-faces'] as unknown[];
  }

  const inline = (style?.layers ?? []).filter((l): l is StyleLayer => isObject(l) && typeof l['id'] === 'string');
  const byId = new Map(inline.map((l) => [l.id, l]));
  // There is something to patch only where the referenced stylesheet arrived.
  // An `href` whose fetch failed leaves the inline layers as the whole style —
  // the alternative is a layer with a style and nothing drawn.
  const referencing = styleDoc !== undefined;
  if (!referencing && typeof style?.href === 'string' && style.href !== '') {
    notes.push('The referenced stylesheet could not be read; the inline layers are used whole rather than as a patch.');
  }
  let patched: StyleLayer[];
  if (referencing) {
    const used = new Set<string>();
    patched = referenced.map((l) => {
      const override = byId.get(l.id);
      if (!override) return structuredClone(l);
      used.add(l.id);
      return mergePatch(l, override) as StyleLayer;
    });
    const ignored = inline.filter((l) => !used.has(l.id)).map((l) => l.id);
    if (ignored.length) {
      notes.push(`The referenced stylesheet has no layer ${ignored.map((id) => `"${id}"`).join(', ')}; the override is ignored, not appended.`);
    }
  } else {
    // The inline-only form: there is no referenced style, so every inline
    // layer is the style rather than an override of one.
    patched = inline.map((l) => structuredClone(l));
  }

  return {
    layers: patched,
    ...(glyphs ? { glyphs } : {}),
    ...(sprite ? { sprite } : {}),
    ...(fontFaces ? { fontFaces } : {}),
    notes,
  };
}

export interface BindingOptions {
  /**
   * The source-layer names the data actually has, when the source delivers
   * named layers (vector tiles). `undefined` means "a single set of features",
   * where the spec says `source-layer` is ignored.
   */
  availableSourceLayers?: string[];
  /** `source.source_layers`: a further restriction of the above. */
  restrictTo?: string[];
}

export interface BindingResult {
  layers: StyleLayer[];
  /** Style layers dropped by the binding rules, with the reason. */
  dropped: { id: string; reason: string }[];
  /**
   * How many of the stylesheet's layers the `source_layers` restriction left
   * unbound. The spec: "Clients SHOULD report how many of the stylesheet's
   * layers the restriction left unbound, so a reader who sees less than they
   * expected learns it was `source_layers` and not the style."
   */
  restrictionUnbound: number;
}

/**
 * The binding rules: which style layers draw this source.
 *
 * SPEC NOTE: for a single feature set the spec says "all style layers that can
 * draw the data apply". Nothing in the document says which those are — a
 * `fill` layer over a point file draws nothing, but the only way to know is to
 * read the data. This client keeps them all (a harmless no-op layer costs
 * nothing) and does not attempt the test; see the feedback list.
 */
export function bindStyleLayers(styleLayers: StyleLayer[], options: BindingOptions = {}): BindingResult {
  const dropped: { id: string; reason: string }[] = [];
  const available = options.availableSourceLayers;
  if (!available) {
    // A single feature set: `source-layer` is ignored outright.
    return { layers: styleLayers.map((l) => ({ ...l, 'source-layer': undefined })), dropped, restrictionUnbound: 0 };
  }
  const restricted = Boolean(options.restrictTo?.length);
  const allowed = new Set(restricted ? (options.restrictTo as string[]).filter((n) => available.includes(n)) : available);
  const layers: StyleLayer[] = [];
  let restrictionUnbound = 0;
  for (const layer of styleLayers) {
    const name = layer['source-layer'];
    if (typeof name !== 'string') {
      // "A style layer naming no `source-layer` at all is kept, even under a
      // `source_layers` restriction": the restriction says which of the data's
      // layers are in play, not that a style layer must name one, and the
      // optimistic rule governs — an unbound layer is the one that loses the map.
      layers.push({ ...layer });
      continue;
    }
    if (!allowed.has(name)) {
      const excluded = restricted && available.includes(name);
      if (excluded) restrictionUnbound += 1;
      dropped.push({
        id: layer.id,
        reason: excluded ? `source-layer "${name}" is excluded by source_layers` : `source-layer "${name}" is not in the data`,
      });
      continue;
    }
    layers.push({ ...layer });
  }
  return { layers, dropped, restrictionUnbound };
}

/** The spec's RECOMMENDED namespaced id. */
export function namespacedId(layerId: string, styleLayerId: string): string {
  return `${layerId}:${styleLayerId}`;
}

const ICON_PROPS = ['icon-image'] as const;
const PATTERN_PROPS = ['fill-pattern', 'line-pattern'] as const;

/**
 * Rewrite literal icon/pattern names to the multi-sprite form
 * `<spriteId>:<name>`. Names built from expressions cannot be rewritten — a
 * Known gap of the spec; this reports them so a UI can say so.
 */
function rewriteSpriteNames(layer: StyleLayer, spriteId: string, unrewritable: string[]): StyleLayer {
  const out = { ...layer };
  const layout = isObject(out['layout']) ? { ...(out['layout'] as Unknown) } : undefined;
  const paint = isObject(out['paint']) ? { ...(out['paint'] as Unknown) } : undefined;
  for (const prop of ICON_PROPS) {
    if (!layout) continue;
    const value = layout[prop];
    if (typeof value === 'string') layout[prop] = `${spriteId}:${value}`;
    else if (value !== undefined) unrewritable.push(`${layer.id}.${prop}`);
  }
  for (const prop of PATTERN_PROPS) {
    if (!paint) continue;
    const value = paint[prop];
    if (typeof value === 'string') paint[prop] = `${spriteId}:${value}`;
    else if (value !== undefined) unrewritable.push(`${layer.id}.${prop}`);
  }
  if (layout) out['layout'] = layout;
  if (paint) out['paint'] = paint;
  return out;
}

export interface MergeOptions {
  /** The MapLibre source id the Layer Object's source was added as. */
  sourceId: string;
  /** Whether the document has more than one sprite, so names need namespacing. */
  spriteId?: string;
  /** Scale every opacity paint property by this factor; 1 leaves the style alone. */
  opacityPaint?: (layer: StyleLayer, factor: number) => Unknown;
  opacity?: number;
}

export interface MergedStyle {
  layers: StyleLayer[];
  /** Icon/pattern names built from expressions, which could not be namespaced. */
  unrewritableIcons: string[];
}

/**
 * The merge rules: namespaced ids, source substitution, opacity, and the
 * Layer Object's zoom range applied *in addition to* the style layer's own.
 */
export function mergeStyle(layer: Layer, styleLayers: StyleLayer[], options: MergeOptions): MergedStyle {
  const unrewritableIcons: string[] = [];
  const factor = options.opacity ?? layer.opacity ?? 1;
  const out = styleLayers.map((raw) => {
    let sl: StyleLayer = { ...raw };
    if (options.spriteId) sl = rewriteSpriteNames(sl, options.spriteId, unrewritableIcons);

    const base = sl;
    const merged: StyleLayer = {
      ...sl,
      id: namespacedId(layer.id, raw.id),
      // Merge rule 2: a style layer's `source` is ignored and replaced.
      source: options.sourceId,
    };
    if (sl['source-layer'] === undefined) delete merged['source-layer'];

    // "Style-layer minzoom/maxzoom/visibility apply in addition to the Layer
    // Object's fields": the intersection of the two ranges.
    const styleMin = typeof sl['minzoom'] === 'number' ? sl['minzoom'] : undefined;
    const styleMax = typeof sl['maxzoom'] === 'number' ? sl['maxzoom'] : undefined;
    const min = layer.minzoom === undefined ? styleMin : styleMin === undefined ? layer.minzoom : Math.max(layer.minzoom, styleMin);
    const max = layer.maxzoom === undefined ? styleMax : styleMax === undefined ? layer.maxzoom : Math.min(layer.maxzoom, styleMax);
    if (min === undefined) delete merged['minzoom'];
    else merged['minzoom'] = min;
    if (max === undefined) delete merged['maxzoom'];
    else merged['maxzoom'] = max;

    if (factor !== 1 && options.opacityPaint) {
      merged['paint'] = { ...(isObject(base['paint']) ? (base['paint'] as Unknown) : {}), ...options.opacityPaint(base, factor) };
    }
    return merged;
  });
  return { layers: out, unrewritableIcons };
}

/**
 * Glyph precedence: "the basemap's `glyphs`, else the first layer (in `layers`
 * order) whose stylesheet declares one."
 */
export function mergeGlyphs(basemapGlyphs: string | undefined, layerGlyphs: (string | undefined)[]): string | undefined {
  return basemapGlyphs ?? layerGlyphs.find((g) => typeof g === 'string' && g !== '');
}

/**
 * Sprites merged into MapLibre's multi-sprite form, each stylesheet's sprite
 * taking the owning `layer.id` as its sprite id.
 *
 * SPEC NOTE: the spec does not say what happens to the *basemap's* own sprite,
 * which in MapLibre's single-sprite form has no id (icons are referenced
 * bare). To keep a basemap's own icons drawing, its sprite is given the
 * reserved id `default`, which MapLibre treats as the unprefixed one.
 */
export function mergeSprites(
  basemapSprite: string | SpriteRef[] | undefined,
  layerSprites: { layerId: string; sprite: string | SpriteRef[] }[],
): SpriteRef[] | string | undefined {
  const out: SpriteRef[] = [];
  if (typeof basemapSprite === 'string') out.push({ id: 'default', url: basemapSprite });
  else if (Array.isArray(basemapSprite)) out.push(...basemapSprite);
  for (const { layerId, sprite } of layerSprites) {
    if (typeof sprite === 'string') out.push({ id: layerId, url: sprite });
    else for (const entry of sprite) out.push({ id: `${layerId}-${entry.id}`, url: entry.url });
  }
  if (out.length === 0) return undefined;
  // One sprite with the reserved id can stay in the simple form.
  if (out.length === 1 && out[0]?.id === 'default') return out[0].url;
  return out;
}

/** The reserved id a basemap style uses to declare where its labels begin. */
export const LABEL_BOUNDARY_LAYER_ID = 'cng:label-boundary';

/**
 * The *label boundary*: the declared `cng:label-boundary` layer if the basemap
 * publishes one — "Clients MUST locate it by its id, and MUST NOT locate it by
 * position or index", and MUST prefer it to the heuristic — else the index of
 * the first `symbol` layer whose layout has a `text-field`, falling back to the
 * first `symbol` layer, else the end of the basemap's layers.
 */
export function labelBoundary(basemapLayers: readonly StyleLayer[]): number {
  const declared = basemapLayers.findIndex((l) => l?.id === LABEL_BOUNDARY_LAYER_ID);
  if (declared !== -1) return declared;
  let firstSymbol = -1;
  for (let i = 0; i < basemapLayers.length; i++) {
    const layer = basemapLayers[i];
    if (!layer || layer['type'] !== 'symbol') continue;
    if (firstSymbol === -1) firstSymbol = i;
    const layout = layer['layout'];
    if (isObject(layout) && layout['text-field'] !== undefined) return i;
  }
  return firstSymbol === -1 ? basemapLayers.length : firstSymbol;
}

/** The id of the layer at the label boundary, which MapLibre's `beforeId` wants. */
export function labelBoundaryId(basemapLayers: readonly StyleLayer[]): string | undefined {
  const at = labelBoundary(basemapLayers);
  return at < basemapLayers.length ? basemapLayers[at]?.id : undefined;
}

/**
 * The normative default portrayal, transcribed from the spec's own
 * examples/default-portrayal.style.json: a fill, a polygon outline, a line and
 * a circle, keyed on geometry type, in neutral grey-blue.
 *
 * "Clients rendering a feature source (`geojson`, `flatgeobuf`, `geoparquet`)
 * with no `style` MUST draw it as that document describes, up to their own
 * translation loss" — so the colours, widths and opacity here are not a client
 * choice and MUST NOT be varied per layer. The only things added are the
 * namespacing prefix every style layer gets and the `source-layer` injection
 * the binding rules need; `source` is dropped because merge rule 2 replaces it.
 */
export function defaultPortrayal(layerId: string, sourceLayer?: string): StyleLayer[] {
  const base: Unknown = sourceLayer ? { 'source-layer': sourceLayer } : {};
  return [
    {
      id: `${layerId}-default-fill`,
      type: 'fill',
      ...base,
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'fill-color': '#4a6f8a', 'fill-opacity': 0.35 },
    },
    {
      id: `${layerId}-default-fill-outline`,
      type: 'line',
      ...base,
      filter: ['==', ['geometry-type'], 'Polygon'],
      layout: { 'line-join': 'round' },
      paint: { 'line-color': '#2c4557', 'line-width': 1 },
    },
    {
      id: `${layerId}-default-line`,
      type: 'line',
      ...base,
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#2c4557', 'line-width': 1.5 },
    },
    {
      id: `${layerId}-default-circle`,
      type: 'circle',
      ...base,
      filter: ['==', ['geometry-type'], 'Point'],
      paint: { 'circle-color': '#4a6f8a', 'circle-radius': 4, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1 },
    },
  ];
}
