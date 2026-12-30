/**
 * cng-map-deckgl — a deck.gl implementation of the Cloud-Native Map spec.
 *
 * Architecture: MapLibre GL renders the basemap and nothing else. Every
 * overlay layer in the map document is drawn by deck.gl, with the document's
 * MapLibre-style drawing rules translated into deck.gl layer props.
 *
 *     const cng = await applyMapDocument(map, 'https://example.com/a.map.json');
 *     console.table(cng.diagnostics);
 */

import { Map as MapLibreMap, addProtocol } from 'maplibre-gl';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import { Protocol as PMTilesProtocol } from 'pmtiles';
import type { Feature } from 'geojson';

import type { Diagnostic, Group, MapDocument, MapLayer, View } from './types.js';
import {
  defaultView,
  effectiveGroup,
  initialVisibility,
  loadMapDocument,
  resolveStyle,
  type Fetcher
} from './document.js';
import { buildBasemapStyle } from './basemap.js';
import { deliversData, resolveSource } from './sources/index.js';
import { defaultPortrayal } from './style/defaults.js';
import { translateStyleLayer, type TranslatedStyleLayer } from './style/translate.js';
import { buildDeckLayers, type PreparedLayer } from './layers.js';

export * from './types.js';
export { compile, convertLegacyFilter, isLegacyFilter } from './style/expressions.js';
export { parseColor } from './style/color.js';
export {
  translateStyleLayer,
  materialize,
  attributeTriggers,
  activeAtZoom,
  DROPPED_PROPERTIES,
  GEOMETRY_FOR_TYPE
} from './style/translate.js';
export { defaultPortrayal } from './style/defaults.js';
export { findLabelBoundary, buildBasemapStyle } from './basemap.js';
export {
  loadMapDocument,
  patchLayers,
  resolveStyle,
  defaultView,
  initialVisibility,
  unionLayerBboxes,
  viewForBbox
} from './document.js';
export {
  bindSourceLayer,
  cachedSelectFeatures,
  layerActiveAtZoom,
  firstPosition
} from './layers.js';
export { selectFeatures, chooseDelivery, supportability, COG_PARAMETERS } from './sources/index.js';
export { legendFromStyle, renderLegend, renderLegendSymbol } from './legend.js';

let pmtilesRegistered = false;
function registerPmtilesProtocol(): void {
  if (pmtilesRegistered) return;
  const protocol = new PMTilesProtocol();
  addProtocol('pmtiles', protocol.tile);
  pmtilesRegistered = true;
}

export interface ApplyOptions {
  /**
   * `true` (default) puts deck.gl layers *inside* MapLibre's layer stack, so
   * `slot: "below-labels"` can be honoured with `beforeId`. `false` draws
   * deck.gl in its own canvas above the map, where every overlay sits above
   * basemap labels regardless of `slot`. See the README's slot measurement.
   */
  interleaved?: boolean;
  fetcher?: Fetcher;
  /** Called whenever the diagnostic list grows. */
  onDiagnostics?: (diagnostics: Diagnostic[]) => void;
  /** Called with a popup's content when a feature is picked. */
  onPopup?: (popup: PopupContent | null) => void;
  /**
   * Zoom quantisation for the *attribute-affecting* half of zoom dependence:
   * per-feature zoom ramps and zoom-dependent `filter`s. Smaller is smoother
   * and more expensive. Default `0.25`. Zoom ramps that do not vary per
   * feature are deck.gl constants and ignore this — they follow the camera
   * continuously at no cost.
   */
  zoomStep?: number;
}

export interface PopupContent {
  layer: MapLayer;
  /** `[label, value]` pairs in the order `popup.attributes` gives. */
  rows: Array<[string, unknown]>;
  lngLat?: [number, number];
}

export interface LayerSwitcherEntry {
  id: string;
  title: string;
  group?: string;
  visible: boolean;
  /** False when the source type could not be loaded at all. */
  renderable: boolean;
  attribution?: string;
  layer: MapLayer;
}

/** The handle returned by `applyMapDocument`. */
export interface CngMap {
  readonly doc: MapDocument;
  /** The Map Object's `thumbnail`, absolutised. Nothing here renders it. */
  readonly thumbnail?: string;
  readonly diagnostics: Diagnostic[];
  readonly map: MapLibreMap;
  readonly overlay: MapLibreOverlay;
  /** Layer-switcher model: groups in `groups` order, then ungrouped layers. */
  switcher(): { groups: Group[]; entries: LayerSwitcherEntry[] };
  setLayerVisible(id: string, visible: boolean): void;
  /** Re-run step 2 for every layer (after a document edit). */
  refresh(): void;
  destroy(): void;
}

/**
 * The spec's rendering algorithm, steps 1-5.
 */
export async function applyMapDocument(
  map: MapLibreMap,
  input: MapDocument | string,
  options: ApplyOptions = {}
): Promise<CngMap> {
  const interleaved = options.interleaved !== false;
  const fetcher = options.fetcher ?? ((u: string) => fetch(u));
  const zoomStep = options.zoomStep ?? 0.25;
  const diagnostics: Diagnostic[] = [];
  const emit = (): void => options.onDiagnostics?.([...diagnostics]);

  registerPmtilesProtocol();

  /* ---- load and resolve the document ---- */
  const loaded = await loadMapDocument(input, fetcher);
  const doc = loaded.doc;
  diagnostics.push(...loaded.diagnostics);

  /* ---- step 1: basemap ---- */
  const basemap = await buildBasemapStyle(doc, fetcher);
  diagnostics.push(...basemap.diagnostics);
  const terrain = (basemap.style as { __terrain?: unknown }).__terrain;
  delete (basemap.style as Record<string, unknown>).__terrain;

  await setStyleAndWait(map, basemap.style);
  if (terrain) {
    const t = terrain as { source: Record<string, unknown>; exaggeration?: number };
    map.addSource('cng-terrain-dem', t.source as never);
    map.setTerrain({ source: 'cng-terrain-dem', exaggeration: t.exaggeration ?? 1 });
  }

  if (!interleaved) {
    diagnostics.push({
      scope: 'map',
      kind: 'unsupported',
      construct: 'slot',
      message:
        'overlaid mode: deck.gl draws in a separate canvas above the whole MapLibre map, so ' +
        'every overlay sits above basemap labels. `slot: "below-labels"` — the spec default — ' +
        'cannot be honoured at all in this mode.'
    });
  } else if (!basemap.labelBoundaryLayerId) {
    diagnostics.push({
      scope: 'map',
      kind: 'info',
      construct: 'slot',
      message:
        'the basemap style has no labelled symbol layer, so there is no label boundary and ' +
        '`below-labels` and `above-labels` are indistinguishable.'
    });
  }

  /* ---- step 2: overlays ---- */
  const visibility = initialVisibility(doc);
  const prepared: PreparedLayer[] = [];

  for (const layer of doc.layers ?? []) {
    const resolved = await resolveSource(layer, diagnostics, fetcher);
    let styleLayers: TranslatedStyleLayer[] = [];

    // Keyed on the delivery actually used, not the canonical source: an
    // `alternates` entry may be a different type with its own source_layers,
    // and may even flip a layer between imagery and data.
    const delivery = resolved.delivery ?? layer.source;

    if (resolved.kind !== 'unsupported' && deliversData(delivery)) {
      const resolvedStyle = await resolveStyle(layer.style, layer.id, fetcher);
      if (resolvedStyle) diagnostics.push(...resolvedStyle.diagnostics);
      const sourceLayerHint = (delivery as { source_layers?: string[] }).source_layers?.[0];
      const mlLayers =
        resolvedStyle && resolvedStyle.layers.length > 0
          ? resolvedStyle.layers
          : defaultPortrayal(resolved.kind === 'vector-tiles' ? sourceLayerHint : undefined);
      styleLayers = mlLayers.map((sl) =>
        translateStyleLayer(sl, {
          layerId: layer.id,
          opacity: layer.opacity,
          visible: layer.visible !== false,
          paintOverrides: layer['maplibre:paint-overrides']
        })
      );
      for (const t of styleLayers) diagnostics.push(...t.diagnostics);
    } else if (resolved.kind === 'raster-tiles' && layer['maplibre:paint-overrides']) {
      diagnostics.push({
        scope: layer.id,
        kind: 'dropped',
        construct: 'maplibre:paint-overrides',
        message:
          'raster paint overrides (raster-resampling, raster-hue-rotate, raster-contrast …) have ' +
          'no deck.gl BitmapLayer equivalent; only opacity is applied.'
      });
    }

    prepared.push({
      layer,
      resolved,
      styleLayers,
      visible: visibility.get(layer.id) ?? true
    });
  }

  /* ---- step 4: camera and limits ---- */
  const view: View = defaultView(doc);
  map.jumpTo({
    center: view.center,
    zoom: view.zoom,
    bearing: view.bearing ?? 0,
    pitch: view.pitch ?? 0
  });
  if (doc.extent?.bbox) {
    const b = doc.extent.bbox;
    const [w, s, e, n] =
      b.length === 6 ? [b[0], b[1], b[3], b[4]] : [b[0], b[1], b[2], b[3]];
    map.setMaxBounds([
      [w, s],
      [e, n]
    ]);
  }
  // `extent.maxzoom` is inclusive, matching MapLibre's own map maxZoom.
  if (doc.extent?.minzoom !== undefined) map.setMinZoom(doc.extent.minzoom);
  if (doc.extent?.maxzoom !== undefined) map.setMaxZoom(doc.extent.maxzoom);
  if (doc.projection && doc.projection !== 'EPSG:3857') {
    diagnostics.push({
      scope: 'map',
      kind: 'unsupported',
      construct: 'projection',
      message:
        `projection "${doc.projection}" is not EPSG:3857. Both MapLibre and deck.gl's ` +
        'MapLibreOverlay use a Web Mercator camera, so the content is presented in Web Mercator.'
    });
  }

  /* ---- the overlay, and the zoom-dependency rebuild loop ---- */
  const overlay = new MapLibreOverlay({
    interleaved,
    layers: []
  });

  const onClick = (info: unknown, layer: MapLayer): void => {
    options.onPopup?.(formatPopup(info, layer));
  };

  /*
   * Rebuilding is split in two, because the two halves cost three orders of
   * magnitude apart:
   *
   * - *constant* props (a zoom ramp that does not vary per feature, e.g. a
   *   `line-width` interpolate over `["zoom"]`) are deck.gl uniforms. Binding
   *   them to the live zoom on every `move` costs a handful of microseconds
   *   and makes the ramp follow the camera smoothly, as MapLibre does.
   * - *per-feature* props and zoom-dependent `filter`s drive GPU attributes,
   *   and regenerating those means walking every feature again. Those are
   *   bound to `attributeZoom`, the quantised zoom, so they are rebuilt once
   *   per `zoomStep` bucket.
   *
   * On top of that, `data` and `extensions` keep their identity between
   * rebuilds (see `src/layers.ts`), so a rebuild that changes neither leaves
   * deck.gl's attributes — including polygon tessellation — untouched.
   */
  let lastZoom = Number.NaN;

  const rebuild = (force = false): void => {
    const zoom = map.getZoom();
    if (!force && zoom === lastZoom) return;
    lastZoom = zoom;
    overlay.setProps({
      layers: buildDeckLayers(prepared, {
        zoom,
        attributeZoom: Math.round(zoom / zoomStep) * zoomStep,
        interleaved,
        labelBoundaryLayerId: basemap.labelBoundaryLayerId,
        onClick,
        onHover: onClick
      })
    });
  };

  map.addControl(overlay);
  rebuild(true);

  const onMove = (): void => rebuild();
  map.on('move', onMove);

  const anyAttributeZoomDependent = prepared.some((p) =>
    p.styleLayers.some((t) => t.attributeZoomDependent)
  );
  if (anyAttributeZoomDependent) {
    diagnostics.push({
      scope: 'map',
      kind: 'approximated',
      construct: 'zoom expressions',
      message:
        `a style property here is zoom-dependent *and* feature-dependent (or a filter reads ` +
        `["zoom"]), so it must become a deck.gl accessor feeding a GPU attribute. Those are ` +
        `re-evaluated at ${zoomStep}-zoom steps rather than continuously, so they visibly ` +
        'stair-step while zooming. Zoom ramps that do not vary per feature are deck.gl ' +
        'constants and do follow the camera every frame.'
    });
  }
  emit();

  const switcher = (): { groups: Group[]; entries: LayerSwitcherEntry[] } => ({
    groups: doc.groups ?? [],
    entries: prepared.map((p) => ({
      id: p.layer.id,
      title: p.layer.title ?? p.layer.id,
      group: effectiveGroup(p.layer, doc),
      visible: p.visible,
      renderable: p.resolved.kind !== 'unsupported',
      attribution: p.layer.attribution,
      layer: p.layer
    }))
  });

  const setLayerVisible = (id: string, visible: boolean): void => {
    const target = prepared.find((p) => p.layer.id === id);
    if (!target) return;
    target.visible = visible;
    const groupId = effectiveGroup(target.layer, doc);
    const group = (doc.groups ?? []).find((g) => g.id === groupId);
    if (visible && group?.visibility_mode === 'exclusive') {
      for (const p of prepared) {
        if (p !== target && effectiveGroup(p.layer, doc) === groupId) p.visible = false;
      }
    }
    rebuild(true);
  };

  return {
    doc,
    thumbnail: doc.thumbnail,
    diagnostics,
    map,
    overlay,
    switcher,
    setLayerVisible,
    refresh: () => rebuild(true),
    destroy: () => {
      map.off('move', onMove);
      map.removeControl(overlay);
    }
  };
}

/**
 * Replace the map's style and wait for it to settle.
 *
 * `diff: false` because a map document is a whole basemap, not a patch on the
 * previous one — and because MapLibre's diffing path can decide an identical
 * style needs no work and never emit `styledata`, which would hang a second
 * `applyMapDocument` on the same map forever. The timeout is a belt-and-braces
 * guard for styles that resolve before the listener is attached.
 */
async function setStyleAndWait(
  map: MapLibreMap,
  style: Record<string, unknown>,
  timeoutMs = 8000
): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    map.once('styledata', done);
    map.setStyle(style as never, { diff: false });
    if (map.isStyleLoaded()) done();
  });
}

/** Build a Popup Object's rows from a deck.gl picking info. */
export function formatPopup(info: unknown, layer: MapLayer): PopupContent | null {
  const i = info as { object?: Feature; coordinate?: [number, number] } | null;
  if (!i?.object || !layer.popup) return null;
  const props = (i.object.properties ?? {}) as Record<string, unknown>;
  const rows = layer.popup.attributes.map(
    (name) => [name, props[name]] as [string, unknown]
  );
  return { layer, rows, lngLat: i.coordinate };
}

/** Convenience: make the MapLibre map and apply a document in one call. */
export async function createCngMap(
  container: HTMLElement | string,
  input: MapDocument | string,
  options: ApplyOptions = {}
): Promise<CngMap> {
  const map = new MapLibreMap({
    container,
    style: { version: 8, sources: {}, layers: [] },
    center: [0, 0],
    zoom: 1,
    attributionControl: { compact: false }
  });
  await map.once('load');
  return applyMapDocument(map, input, options);
}
