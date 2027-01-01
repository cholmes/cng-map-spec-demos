/**
 * Loading, resolving and normalising a map document.
 *
 * Covers the spec's General rules (relative references, unknown fields),
 * the Style Object's href+layers patch rule and four-key rule, the default
 * `view`, and exclusive-group visibility.
 */

import type {
  Bbox,
  Diagnostic,
  Extent,
  Group,
  Interaction,
  MapDocument,
  MapLayer,
  MapLibreStyleLayer,
  Popup,
  ProjectionObject,
  ResolvedView,
  StyleObject
} from './types.js';

/** Keys of a referenced style document that the spec says apply. */
export const STYLE_KEYS_HONOURED = ['layers', 'sprite', 'glyphs', 'font-faces'] as const;

export interface LoadedDocument {
  doc: MapDocument;
  /** The URL the document was retrieved from, if any. */
  baseUrl?: string;
  diagnostics: Diagnostic[];
}

export type Fetcher = (url: string) => Promise<Response>;

const defaultFetch: Fetcher = (url) => fetch(url);

/* ------------------------------------------------------------------ *
 * Loading
 * ------------------------------------------------------------------ */

export async function loadMapDocument(
  input: MapDocument | string,
  fetcher: Fetcher = defaultFetch
): Promise<LoadedDocument> {
  const diagnostics: Diagnostic[] = [];
  let doc: MapDocument;
  let baseUrl: string | undefined;

  if (typeof input === 'string') {
    const res = await fetcher(input);
    if (!res.ok) throw new Error(`Failed to fetch map document ${input}: ${res.status} ${res.statusText}`);
    doc = (await res.json()) as MapDocument;
    baseUrl = input;
  } else {
    doc = input;
  }

  if (doc.type !== 'Map') {
    diagnostics.push({
      scope: 'map',
      kind: 'loaded',
      construct: 'type',
      message: `document "type" is ${JSON.stringify(doc.type)}, expected "Map"`
    });
  }
  const major = majorVersion(doc.map_version);
  if (major !== null && major !== '0.1') {
    diagnostics.push({
      scope: 'map',
      kind: 'loaded',
      construct: 'map_version',
      message:
        `document declares map_version ${doc.map_version}; this client implements 0.1.x. ` +
        'Reading it anyway under the version-tolerance rule, ignoring unknown fields.'
    });
  }

  diagnostics.push(...extensionDiagnostics(doc));

  const selfLink = doc.links?.find((l) => l.rel === 'self')?.href;
  const base = selfLink ?? baseUrl;
  if (!base) {
    const relatives = collectRelativeRefs(doc);
    if (relatives.length > 0) {
      diagnostics.push({
        scope: 'map',
        kind: 'skipped',
        construct: 'relative references',
        message:
          'the document has no `self` link and was not fetched from a URL, so relative ' +
          `references cannot be resolved: ${relatives.join(', ')}`
      });
    }
  }

  return { doc: absolutize(doc, base), baseUrl: base, diagnostics };
}

/**
 * An official extension identifier: `extensions/<name>/schema.json` under the
 * spec repository's pages. Anything else in `extensions` is a vendor
 * extension, silently ignored per the unknown-fields rule.
 */
const OFFICIAL_EXTENSION_URI = /^https:\/\/cholmes\.github\.io\/cng-map-spec\/extensions\/([a-z0-9-]+)\/schema\.json$/;

/**
 * Official extensions this client implements: it reads their fields and either
 * acts on them or reports the precise degradation where the field appears.
 *
 * - `styles` — style/translate.ts (partial: sprite and glyphs are reported
 *   `approximated` per stylesheet).
 * - `legends` — legend.ts.
 * - `popups` — `popup`/`tooltip`/`highlight` via `layerInteraction` and the
 *   picking pass.
 * - `groups` — `initialVisibility`/`exclusiveGroupLosers`.
 * - `projections` — recognized, not rendered: deck.gl is Web-Mercator-only,
 *   and a non-3857 `projection` is already reported `approximated` where the
 *   field appears, so a blanket note here would double-report (and would be
 *   false for a declared-but-3857 document using only the `crs` hint).
 * - `alternates` — sources/alternates.ts.
 * - `ogc-services` — `wms`/`wmts` in sources/tiles.ts.
 * - `controls` — `interaction` via `interactionPlan`.
 * - `maplibre` — basemap.ts (light/sky/projection/transition) and
 *   `maplibre:paint-overrides` in layers.ts.
 *
 * Not here, so declaring them draws a map-level `approximated` note:
 * `provenance`, `filters`, `annotations`, `session-delta` — their fields are
 * silently ignored by this client.
 */
export const IMPLEMENTED_EXTENSIONS: ReadonlySet<string> = new Set([
  'styles',
  'legends',
  'popups',
  'groups',
  'projections',
  'alternates',
  'ogc-services',
  'controls',
  'maplibre'
]);

/**
 * A map-level `approximated` note for every *official* extension the document
 * declares that this client does not implement, named by short name. Vendor
 * extensions (any other URI) stay silently ignored per the unknown-fields
 * rule.
 */
export function extensionDiagnostics(doc: MapDocument): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const uri of doc.extensions ?? []) {
    if (typeof uri !== 'string') continue;
    const name = OFFICIAL_EXTENSION_URI.exec(uri)?.[1];
    if (name && !IMPLEMENTED_EXTENSIONS.has(name)) {
      out.push({
        scope: 'map',
        kind: 'approximated',
        construct: 'extensions',
        message:
          `document declares the official "${name}" extension, which this client does not ` +
          'implement; its fields are ignored and the map is drawn without them.'
      });
    }
  }
  return out;
}

/** During 0.x the minor version plays the major-version role. */
export function majorVersion(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const parts = v.split('.');
  if (parts[0] === '0') return `0.${parts[1] ?? '0'}`;
  return parts[0] ?? null;
}

/**
 * Keys holding a reference that resolves against the document's base.
 * `thumbnail` is a bare URL rather than an `href`, so it needs naming here —
 * a client that only walks `href` keys silently leaves it relative.
 */
const REF_KEYS = new Set(['href', 'thumbnail', 'template']);

/**
 * The URL-template carve-out: "An `xyz` `href` containing `{z}`, `{x}`, `{y}`
 * or `{s}` is a template, not a URL. If it is relative, a client resolves it
 * as a URL and then **restores the braces** — percent-encoding them, as a URL
 * parser will, breaks the template." The same applies to a `wmts` `template`.
 *
 * `URL.toString()` writes `%7B`/`%7D`, and some paths upper- or lower-case the
 * escape, so the restore is case-insensitive. An absolute template never
 * reaches this function: `absolutize` leaves it untouched.
 */
function restoreBraces(url: string): string {
  return url.replace(/%7B/gi, '{').replace(/%7D/gi, '}');
}

function collectRelativeRefs(doc: MapDocument): string[] {
  const out: string[] = [];
  walk(doc, (obj) => {
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (REF_KEYS.has(k) && typeof v === 'string' && !isAbsolute(v) && !isDataUri(v)) out.push(v);
    }
  });
  return out;
}

function isDataUri(href: string): boolean {
  return href.startsWith('data:');
}

function isAbsolute(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('data:') || href.startsWith('blob:');
}

/** Rewrite every relative `href` against `base`. Does not mutate the input. */
export function absolutize(doc: MapDocument, base?: string): MapDocument {
  if (!base) return doc;
  const clone = structuredClone(doc) as MapDocument;
  walk(clone, (obj) => {
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (REF_KEYS.has(k) && typeof v === 'string' && !isAbsolute(v) && !isDataUri(v)) {
        try {
          obj[k] = restoreBraces(new URL(v, base).toString());
        } catch {
          /* leave it be; a diagnostic was already raised */
        }
      }
    }
  });
  return clone;
}

function walk(node: unknown, visit: (obj: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit);
    return;
  }
  if (node && typeof node === 'object') {
    visit(node as Record<string, unknown>);
    for (const v of Object.values(node as Record<string, unknown>)) walk(v, visit);
  }
}

/* ------------------------------------------------------------------ *
 * Style resolution
 * ------------------------------------------------------------------ */

export interface ResolvedStyle {
  layers: MapLibreStyleLayer[];
  sprite?: unknown;
  glyphs?: string;
  fontFaces?: unknown[];
  diagnostics: Diagnostic[];
}

/**
 * Resolve a Style Object into the style layers that will be applied.
 *
 * Implements the patch rule: when both `href` and `layers` are given, an
 * inline layer whose `id` matches a referenced layer replaces it in place,
 * and the remaining inline layers apply after the referenced ones.
 */
export async function resolveStyle(
  style: StyleObject | undefined,
  scope: string,
  fetcher: Fetcher = defaultFetch
): Promise<ResolvedStyle | null> {
  if (!style) return null;
  const diagnostics: Diagnostic[] = [];
  let referenced: MapLibreStyleLayer[] = [];
  let sprite: unknown;
  let glyphs: string | undefined;
  let fontFaces: unknown[] | undefined;

  if (style.href) {
    const res = await fetcher(style.href);
    if (!res.ok) {
      diagnostics.push({
        scope,
        kind: 'failed',
        construct: 'style.href',
        message: `could not fetch stylesheet ${style.href}: ${res.status} ${res.statusText}`
      });
    } else {
      const sheet = (await res.json()) as Record<string, unknown>;
      referenced = Array.isArray(sheet.layers) ? (sheet.layers as MapLibreStyleLayer[]) : [];
      sprite = sheet.sprite;
      glyphs = typeof sheet.glyphs === 'string' ? sheet.glyphs : undefined;
      fontFaces = Array.isArray(sheet['font-faces']) ? (sheet['font-faces'] as unknown[]) : undefined;
      const ignored = Object.keys(sheet).filter(
        (k) => !STYLE_KEYS_HONOURED.includes(k as never) && k !== 'version' && k !== 'name' && k !== 'metadata'
      );
      if (ignored.length > 0) {
        diagnostics.push({
          scope,
          kind: 'loaded',
          construct: 'style document keys',
          message: `ignored per the four-key rule: ${ignored.join(', ')}`
        });
      }
      if (sprite) {
        diagnostics.push({
          scope,
          kind: 'approximated',
          construct: 'sprite',
          message:
            'the stylesheet declares a sprite. This implementation does not load sprite ' +
            'atlases, so icon-image, fill-pattern and line-pattern values have no effect.'
        });
      }
      if (glyphs) {
        diagnostics.push({
          scope,
          kind: 'approximated',
          construct: 'glyphs',
          message:
            'the stylesheet declares a glyphs template. deck.gl TextLayer rasterises local ' +
            'fonts rather than fetching SDF glyph PBFs, so the glyph template is unused.'
        });
      }
    }
  }

  const inline = style.layers ?? [];
  const layers = patchLayers(referenced, inline, !!style.href);
  if (style.href && inline.length > 0) {
    const ignored = unmatchedOverrides(referenced, inline);
    if (ignored.length > 0) {
      diagnostics.push({
        scope,
        kind: 'loaded',
        construct: 'style.layers',
        message:
          `inline override layer(s) ${ignored.join(', ')} name ids the referenced style does ` +
          'not contain, so they are ignored rather than appended: an override is a statement ' +
          'about something that exists.'
      });
    }
  }
  if (layers.length === 0) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'style',
      message: 'style resolved to zero layers; falling back to the default portrayal'
    });
  }
  return { layers, sprite, glyphs, fontFaces, diagnostics };
}

/**
 * The Style Object patch rule. Exported for tests.
 *
 * "The patch is an RFC 7396 JSON Merge Patch, with one exception: `layers`
 * merges by each layer's `id`, and an override layer whose `id` the referenced
 * style does not contain is ignored." So an inline layer merges into the
 * referenced layer of the same id property by property, an explicit `null`
 * member deletes the member it names, and arrays and scalars replace.
 *
 * `hasReference` is whether the Style Object carried an `href` at all: the
 * inline-only form is the whole style and keeps every layer, while under a
 * reference an override naming an id the style lacks is dropped — "an override
 * is a statement about something that exists". A reference that resolved to
 * zero layers is still a reference, which is why this is a separate argument
 * rather than `referenced.length > 0`.
 */
export function patchLayers(
  referenced: MapLibreStyleLayer[],
  inline: MapLibreStyleLayer[],
  hasReference = referenced.length > 0
): MapLibreStyleLayer[] {
  if (!hasReference) return [...inline];
  if (inline.length === 0) return [...referenced];
  const byId = new Map(inline.map((l) => [l.id, l]));
  return referenced.map((l) => {
    const patch = byId.get(l.id);
    return patch ? (mergePatch(l, patch) as MapLibreStyleLayer) : l;
  });
}

/** Ids of inline layers the referenced style does not contain: ignored. */
export function unmatchedOverrides(
  referenced: MapLibreStyleLayer[],
  inline: MapLibreStyleLayer[]
): string[] {
  const ids = new Set(referenced.map((l) => l.id));
  return inline.map((l) => l.id).filter((id) => !ids.has(id));
}

/** RFC 7396 JSON Merge Patch. Objects merge recursively; `null` deletes. */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/* ------------------------------------------------------------------ *
 * View and groups
 * ------------------------------------------------------------------ */

/**
 * The opening camera, resolved.
 *
 * A `view` with a `bbox` is fitted to the viewport, and **`bbox` wins when
 * both are present**: "a document carrying both is one an editor re-saved, and
 * the box is the authored intent". `bearing` and `pitch` apply to either form.
 * With no `view` at all: `extent.bbox`, else the union of layer bboxes, else
 * the world.
 */
export function defaultView(doc: MapDocument): ResolvedView {
  const view = doc.view;
  if (view) {
    const camera =
      view.bbox && view.bbox.length >= 4
        ? viewForBbox(view.bbox)
        : { center: view.center ?? [0, 0], zoom: view.zoom ?? 1 };
    return {
      center: camera.center,
      zoom: camera.zoom,
      ...(view.bearing !== undefined ? { bearing: view.bearing } : {}),
      ...(view.pitch !== undefined ? { pitch: view.pitch } : {})
    };
  }
  const bbox = doc.extent?.bbox ?? unionLayerBboxes(doc.layers ?? []);
  if (!bbox) return { center: [0, 0], zoom: 1 };
  return viewForBbox(bbox);
}

export function unionLayerBboxes(layers: MapLayer[]): Bbox | null {
  const boxes = layers.map((l) => l.bbox).filter((b): b is Bbox => Array.isArray(b) && b.length >= 4);
  if (boxes.length === 0) return null;
  const west = Math.min(...boxes.map((b) => b[0]));
  const south = Math.min(...boxes.map((b) => b[1]));
  const east = Math.max(...boxes.map((b) => (b.length === 6 ? b[3] : b[2])));
  const north = Math.max(...boxes.map((b) => (b.length === 6 ? b[4] : b[3])));
  return [west, south, east, north];
}

/** A rough fit: deck.gl's WebMercatorViewport.fitBounds needs a viewport size. */
export function viewForBbox(bbox: Bbox, padding = 0.9): ResolvedView {
  const [w, s] = [bbox[0], bbox[1]];
  const [e, n] = bbox.length === 6 ? [bbox[3], bbox[4]] : [bbox[2], bbox[3]];
  const center: [number, number] = [(w + e) / 2, (s + n) / 2];
  const lonSpan = Math.max(Math.abs(e - w), 1e-6);
  const latSpan = Math.max(Math.abs(n - s), 1e-6);
  const zoomLon = Math.log2(360 / lonSpan);
  const zoomLat = Math.log2(180 / latSpan);
  const zoom = Math.max(0, Math.min(22, Math.min(zoomLon, zoomLat) * padding));
  return { center, zoom };
}

/**
 * Exclusive groups: "if more than one member is `visible` when the map loads,
 * clients MUST show only the last in `layers` order".
 * Returns a map of layer id -> initial visibility.
 */
export function initialVisibility(doc: MapDocument): Map<string, boolean> {
  const vis = new Map<string, boolean>();
  for (const l of doc.layers ?? []) vis.set(l.id, l.visible !== false);
  for (const [loser] of exclusiveGroupLosers(doc)) vis.set(loser, false);
  return vis;
}

/**
 * Which layers an exclusive group turned off at load, and which member took
 * the slot — the reason a `hidden-by-group` status "SHOULD name that member".
 * Returns loser id -> winner id.
 */
export function exclusiveGroupLosers(doc: MapDocument): Map<string, string> {
  const layers = doc.layers ?? [];
  const out = new Map<string, string>();
  const vis = new Map<string, boolean>();
  for (const l of layers) vis.set(l.id, l.visible !== false);

  const groups = new Map<string, Group>((doc.groups ?? []).map((g) => [g.id, g]));
  for (const [gid, group] of groups) {
    if (group.visibility_mode !== 'exclusive') continue;
    const members = layers.filter((l) => l.group === gid);
    const visibleMembers = members.filter((l) => vis.get(l.id));
    if (visibleMembers.length > 1) {
      const winner = visibleMembers[visibleMembers.length - 1]!.id;
      for (const m of visibleMembers.slice(0, -1)) out.set(m.id, winner);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Normalisation: legacy spellings and new optional objects
 * ------------------------------------------------------------------ */

/**
 * The extent's reachable zooms, `[min, max]` both inclusive.
 *
 * `extent.zoom_range` is the current spelling; `extent.minzoom`/`maxzoom`
 * (0.1.0, also both inclusive) are read as a legacy alias and lose to
 * `zoom_range` when both appear. Either end may be undefined.
 */
export function extentZoomRange(
  extent: Extent | undefined
): { min?: number; max?: number } {
  if (!extent) return {};
  if (Array.isArray(extent.zoom_range)) {
    const [min, max] = extent.zoom_range;
    return {
      min: typeof min === 'number' ? min : undefined,
      max: typeof max === 'number' ? max : undefined
    };
  }
  return {
    min: typeof extent.minzoom === 'number' ? extent.minzoom : undefined,
    max: typeof extent.maxzoom === 'number' ? extent.maxzoom : undefined
  };
}

/** A Layer's effective click/hover behavior, with the legacy alias applied. */
export interface LayerInteraction {
  /** Shown on click. */
  popup?: Popup;
  /** Shown on hover. */
  tooltip?: Popup;
  highlight: boolean;
}

/**
 * Read a Layer's `popup`/`tooltip`/`highlight`, honouring the removed
 * `popup.trigger`: a 0.1.0 `popup` with `trigger: "hover"` reads as a
 * `tooltip` (and is then not a click popup), unless the layer already has an
 * explicit `tooltip`, which wins.
 */
export function layerInteraction(layer: MapLayer): LayerInteraction {
  const highlight = layer.highlight === true;
  const tooltip = layer.tooltip;
  const popup = layer.popup;
  if (popup?.trigger === 'hover') {
    return { tooltip: tooltip ?? popup, highlight };
  }
  return { popup, tooltip, highlight };
}

/**
 * The projection's authority code: the string form, or the object form's
 * `code`. ESRI `102100` MUST be read as `EPSG:3857`. Default `EPSG:3857`.
 */
export function projectionCode(projection: string | ProjectionObject | undefined): string {
  const raw = typeof projection === 'string' ? projection : projection?.code;
  if (!raw) return 'EPSG:3857';
  if (/(^|:)102100$/.test(raw)) return 'EPSG:3857';
  return raw;
}

/** How `interaction` maps onto MapLibre's camera handlers. */
export interface InteractionPlan {
  scrollZoom: boolean;
  dragPan: boolean;
  dragRotate: boolean;
  keyboard: boolean;
  /** MapLibre's combined pinch handler. */
  touchZoomRotate: boolean;
  /** Rotation within the pinch handler (`touchZoomRotate.disableRotation()`). */
  touchRotation: boolean;
  diagnostics: Diagnostic[];
}

/**
 * Translate the Interaction Object into MapLibre handler switches.
 *
 * MapLibre folds pinch-zoom and two-finger rotate into one handler
 * (`touchZoomRotate`), with rotation separately switchable inside it — so
 * `touch_zoom: false` with `touch_rotate: true` cannot be honoured: disabling
 * the handler takes rotation with it, and that case is reported.
 */
export function interactionPlan(interaction: Interaction | undefined): InteractionPlan {
  const on = (v: unknown): boolean => v !== false;
  const i = interaction ?? {};
  const diagnostics: Diagnostic[] = [];
  const touchZoom = on(i.touch_zoom);
  const touchRotate = on(i.touch_rotate);
  if (!touchZoom && touchRotate) {
    diagnostics.push({
      scope: 'map',
      kind: 'approximated',
      construct: 'interaction.touch_rotate',
      message:
        'touch_zoom is false but touch_rotate is true: MapLibre implements both in one ' +
        'touchZoomRotate handler, so disabling pinch-zoom disables two-finger rotate too.'
    });
  }
  return {
    scrollZoom: on(i.scroll_zoom),
    dragPan: on(i.drag_pan),
    dragRotate: on(i.drag_rotate),
    keyboard: on(i.keyboard),
    touchZoomRotate: touchZoom,
    touchRotation: touchZoom && touchRotate,
    diagnostics
  };
}

/** A layer's `group` that matches no Group Object is ignored. */
export function effectiveGroup(layer: MapLayer, doc: MapDocument): string | undefined {
  if (!layer.group) return undefined;
  return (doc.groups ?? []).some((g) => g.id === layer.group) ? layer.group : undefined;
}
