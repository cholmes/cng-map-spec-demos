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
  StyleObject,
  View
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
      kind: 'info',
      construct: 'type',
      message: `document "type" is ${JSON.stringify(doc.type)}, expected "Map"`
    });
  }
  const major = majorVersion(doc.map_version);
  if (major !== null && major !== '0.1') {
    diagnostics.push({
      scope: 'map',
      kind: 'info',
      construct: 'map_version',
      message:
        `document declares map_version ${doc.map_version}; this client implements 0.1.x. ` +
        'Reading it anyway under the version-tolerance rule, ignoring unknown fields.'
    });
  }

  const selfLink = doc.links?.find((l) => l.rel === 'self')?.href;
  const base = selfLink ?? baseUrl;
  if (!base) {
    const relatives = collectRelativeRefs(doc);
    if (relatives.length > 0) {
      diagnostics.push({
        scope: 'map',
        kind: 'unsupported',
        construct: 'relative references',
        message:
          'the document has no `self` link and was not fetched from a URL, so relative ' +
          `references cannot be resolved: ${relatives.join(', ')}`
      });
    }
  }

  return { doc: absolutize(doc, base), baseUrl: base, diagnostics };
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
const REF_KEYS = new Set(['href', 'thumbnail']);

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
          obj[k] = new URL(v, base).toString();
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
        kind: 'unsupported',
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
          kind: 'info',
          construct: 'style document keys',
          message: `ignored per the four-key rule: ${ignored.join(', ')}`
        });
      }
      if (sprite) {
        diagnostics.push({
          scope,
          kind: 'dropped',
          construct: 'sprite',
          message:
            'the stylesheet declares a sprite. This implementation does not load sprite ' +
            'atlases, so icon-image, fill-pattern and line-pattern values have no effect.'
        });
      }
      if (glyphs) {
        diagnostics.push({
          scope,
          kind: 'dropped',
          construct: 'glyphs',
          message:
            'the stylesheet declares a glyphs template. deck.gl TextLayer rasterises local ' +
            'fonts rather than fetching SDF glyph PBFs, so the glyph template is unused.'
        });
      }
    }
  }

  const layers = patchLayers(referenced, style.layers ?? []);
  if (layers.length === 0) {
    diagnostics.push({
      scope,
      kind: 'info',
      construct: 'style',
      message: 'style resolved to zero layers; falling back to the default portrayal'
    });
  }
  return { layers, sprite, glyphs, fontFaces, diagnostics };
}

/** The Style Object patch rule. Exported for tests. */
export function patchLayers(
  referenced: MapLibreStyleLayer[],
  inline: MapLibreStyleLayer[]
): MapLibreStyleLayer[] {
  if (inline.length === 0) return [...referenced];
  if (referenced.length === 0) return [...inline];
  const byId = new Map(inline.map((l) => [l.id, l]));
  const used = new Set<string>();
  const out = referenced.map((l) => {
    const replacement = byId.get(l.id);
    if (replacement) {
      used.add(l.id);
      return replacement;
    }
    return l;
  });
  for (const l of inline) if (!used.has(l.id)) out.push(l);
  return out;
}

/* ------------------------------------------------------------------ *
 * View and groups
 * ------------------------------------------------------------------ */

/** `extent.bbox`, else the union of layer bboxes, else the world. */
export function defaultView(doc: MapDocument): View {
  if (doc.view) return doc.view;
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
export function viewForBbox(bbox: Bbox, padding = 0.9): View {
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
  const layers = doc.layers ?? [];
  const vis = new Map<string, boolean>();
  for (const l of layers) vis.set(l.id, l.visible !== false);

  const groups = new Map<string, Group>((doc.groups ?? []).map((g) => [g.id, g]));
  for (const [gid, group] of groups) {
    if (group.visibility_mode !== 'exclusive') continue;
    const members = layers.filter((l) => l.group === gid);
    const visibleMembers = members.filter((l) => vis.get(l.id));
    if (visibleMembers.length > 1) {
      for (const m of visibleMembers.slice(0, -1)) vis.set(m.id, false);
    }
  }
  return vis;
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
