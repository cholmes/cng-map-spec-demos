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
import { MapboxOverlay } from '@deck.gl/mapbox';
import { Protocol as PMTilesProtocol } from 'pmtiles';
import type { Feature } from 'geojson';

import type {
  Diagnostic,
  Group,
  MapDocument,
  MapLayer,
  ResolvedView
} from './types.js';
import type { Popup } from './types.js';
import {
  defaultView,
  effectiveGroup,
  exclusiveGroupLosers,
  extentZoomRange,
  initialVisibility,
  interactionPlan,
  layerInteraction,
  loadMapDocument,
  projectionCode,
  resolveStyle,
  type Fetcher
} from './document.js';
import { buildBasemapStyle, placementDiagnostics } from './basemap.js';
import {
  planCameraMove,
  prefersReducedMotion,
  type CameraMode,
  type CameraState
} from './camera.js';
import { deliversData, resolveSource } from './sources/index.js';
import { defaultPortrayalFor } from './style/defaults.js';
import { type TranslatedStyleLayer } from './style/translate.js';
import {
  buildDeckLayers,
  prepareStyleLayers,
  unboundStyleLayers,
  type PreparedLayer
} from './layers.js';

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
export { defaultPortrayal, defaultPortrayalFor } from './style/defaults.js';
export { findLabelBoundary, buildBasemapStyle, placementDiagnostics } from './basemap.js';
export {
  loadMapDocument,
  extensionDiagnostics,
  IMPLEMENTED_EXTENSIONS,
  patchLayers,
  mergePatch,
  unmatchedOverrides,
  exclusiveGroupLosers,
  resolveStyle,
  defaultView,
  initialVisibility,
  unionLayerBboxes,
  viewForBbox,
  extentZoomRange,
  layerInteraction,
  projectionCode,
  interactionPlan,
  type LayerInteraction,
  type InteractionPlan
} from './document.js';
export {
  bindSourceLayer,
  cachedSelectFeatures,
  layerActiveAtZoom,
  prepareStyleLayers,
  unboundStyleLayers,
  firstPosition
} from './layers.js';
export {
  selectFeatures,
  chooseDelivery,
  supportability,
  FAST_TILE_HOSTS,
  type ChooseDeliveryOptions,
  COG_PARAMETERS,
  COG_GPU_PARAMETERS,
  cogGpuEnabled,
  setCogGpuEnabled
} from './sources/index.js';
export { legendFromStyle, renderLegend, renderLegendSymbol } from './legend.js';
export {
  planCameraMove,
  prefersReducedMotion,
  viewIsEssentiallyUnchanged,
  type CameraMode,
  type CameraPlanOptions,
  type CameraState
} from './camera.js';
export {
  getCurrentView,
  exportMapDocument,
  serializeMapDocument,
  slugifyTitle,
  parseMapDocument,
  type CameraLike
} from './export.js';

let pmtilesRegistered = false;
function registerPmtilesProtocol(): void {
  if (pmtilesRegistered) return;
  const protocol = new PMTilesProtocol();
  addProtocol('pmtiles', protocol.tile);
  pmtilesRegistered = true;
}

/**
 * deck.gl 9's `MapboxOverlay` reads `map.transform`: the canvas height, the
 * terrain elevation, and the private `_nearZ`/`_farZ` planes. MapLibre 6
 * removed that property from the public `Map`, so the overlay throws once a
 * frame and draws nothing. (deck.gl 10 ships `@deck.gl/maplibre`, which knows
 * about MapLibre 6 — but deck.gl 10 cannot run the GPU COG path; see the
 * README's note on the version pairing.)
 *
 * Everything the overlay reads is recoverable or optional: the height is the
 * canvas height, `elevation` only matters under MapLibre terrain, which this
 * architecture already drops (friction #3), and MapLibre passes the real near
 * and far planes to custom layers in `renderParameters`, which the overlay
 * prefers anyway. So a read-only stand-in is enough.
 */
function adaptOverlayToMapLibre6(map: MapLibreMap): void {
  if ('transform' in map) return;
  Object.defineProperty(map, 'transform', {
    configurable: true,
    get: () => ({ height: map.getCanvas().clientHeight, width: map.getCanvas().clientWidth })
  });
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
  /** Called with a popup's content when a feature is clicked. */
  onPopup?: (popup: PopupContent | null) => void;
  /**
   * Called with a tooltip's content while a feature with a `tooltip` is
   * hovered, and with `null` when the pointer leaves it.
   */
  onTooltip?: (tooltip: PopupContent | null) => void;
  /**
   * Zoom quantisation for the *attribute-affecting* half of zoom dependence:
   * per-feature zoom ramps and zoom-dependent `filter`s. Smaller is smoother
   * and more expensive. Default `0.25`. Zoom ramps that do not vary per
   * feature are deck.gl constants and ignore this — they follow the camera
   * continuously at no cost.
   */
  zoomStep?: number;
  /**
   * Hosts whose `tilejson` or `xyz` deliveries are preferred over every other
   * delivery when choosing among a source and its alternates. A client-level
   * preference; default `FAST_TILE_HOSTS` (`["portolan-sdi.org"]`, subdomains
   * included).
   */
  fastTileHosts?: string[];
  /**
   * How the camera reaches the document's view. `"jump"` (the default) cuts
   * to it; `"fly"` takes MapLibre's arc — out, across and back in — started
   * before the overlays are built, so the document's layers load while the
   * camera is still moving.
   *
   * `"fly"` degrades to a jump by itself when there is nothing to animate:
   * a view the camera is already at, or a reader who asked for reduced
   * motion. The first document of a session is the caller's call — a flight
   * from wherever the map was constructed is a flight from nowhere — so the
   * demo passes `"jump"` for it and `"fly"` for every document after.
   */
  camera?: CameraMode;
  /** Passed to `flyTo` under `camera: "fly"`: `speed`, `curve`, `maxDuration`. */
  flyOptions?: Record<string, unknown>;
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
  /**
   * The Map Object's own `attribution` — the map composition's, not any
   * source's. "Renderers collect attribution from sources and so have no home
   * for this one: surfacing it is the embedding application's job", and "a
   * rendering library SHOULD return it rather than draw it". So it is returned
   * here and drawn nowhere; per-layer attribution reaches MapLibre's control
   * through the sources and the switcher entries.
   */
  readonly attribution?: string;
  readonly diagnostics: Diagnostic[];
  readonly map: MapLibreMap;
  readonly overlay: MapboxOverlay;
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
  // Terrain is decided after step 2: whether it can be honoured depends on
  // whether deck.gl ends up with anything to draw. See `applyTerrain` below.
  map.setTerrain(null);

  diagnostics.push(...placementDiagnostics(doc, interleaved, basemap.labelBoundaryLayerId));

  /* ---- step 2: overlays ---- */
  const visibility = initialVisibility(doc);
  const losers = exclusiveGroupLosers(doc);
  const prepared: PreparedLayer[] = [];

  /*
   * Seed the two "not drawn on purpose" statuses. "`hidden` and
   * `hidden-by-group` are separate because readers ask different questions
   * about them ('I turned that off' versus 'why did that one go away')", and
   * `hidden-by-group` "SHOULD name that member" — so the winner's id is in the
   * reason.
   */
  for (const layer of doc.layers ?? []) {
    const winner = losers.get(layer.id);
    if (winner) {
      diagnostics.push({
        scope: layer.id,
        kind: 'hidden-by-group',
        construct: 'groups',
        message:
          `the exclusive group "${layer.group}" gave the slot to "${winner}", the last visible ` +
          'member in `layers` order, so this layer starts hidden even though it asks to be visible.'
      });
    } else if (layer.visible === false) {
      diagnostics.push({
        scope: layer.id,
        kind: 'hidden',
        construct: 'visible',
        message: 'the document asks for this layer to start hidden (`visible: false`).'
      });
    }
  }

  for (const layer of doc.layers ?? []) {
    const resolved = await resolveSource(layer, diagnostics, fetcher, {
      fastTileHosts: options.fastTileHosts
    });
    let styleLayers: TranslatedStyleLayer[] = [];

    // Keyed on the delivery actually used, not the canonical source: an
    // `alternates` entry may be a different type with its own source_layers,
    // and may even flip a layer between imagery and data.
    const delivery = resolved.delivery ?? layer.source;

    if (resolved.kind !== 'unsupported' && deliversData(delivery)) {
      const resolvedStyle = await resolveStyle(layer.style, layer.id, fetcher);
      if (resolvedStyle) diagnostics.push(...resolvedStyle.diagnostics);
      const authored = resolvedStyle && resolvedStyle.layers.length > 0 ? resolvedStyle.layers : null;
      const mlLayers =
        authored ??
        defaultPortrayalFor(delivery, resolved.kind === 'vector-tiles', layer.id, diagnostics);
      styleLayers = prepareStyleLayers(layer, mlLayers);
      for (const t of styleLayers) diagnostics.push(...t.diagnostics);

      /*
       * "Clients SHOULD report how many of the stylesheet's layers the
       * restriction left unbound, so a reader who sees less than they expected
       * learns it was `source_layers` and not the style." Only for an authored
       * stylesheet under a `source_layers` restriction: the default portrayal
       * is generated *from* `source_layers`, so it can never be unbound by it.
       */
      const restrict = (delivery as { source_layers?: string[] }).source_layers;
      if (authored && resolved.kind === 'vector-tiles' && restrict && restrict.length > 0) {
        const unbound = unboundStyleLayers(styleLayers, resolved.availableLayers);
        if (unbound.length > 0) {
          diagnostics.push({
            scope: layer.id,
            kind: 'loaded',
            construct: 'source_layers',
            message:
              `\`source_layers\` (${restrict.join(', ')}) left ${unbound.length} of ` +
              `${styleLayers.length} stylesheet layers unbound — they name ` +
              `${[...new Set(unbound)].join(', ')}, which the source does not put in play. ` +
              'Those layers are not drawn; the restriction is authoritative, not the style.'
          });
        }
      }
    } else if (resolved.kind === 'raster-tiles' && layer['maplibre:paint-overrides']) {
      diagnostics.push({
        scope: layer.id,
        kind: 'approximated',
        construct: 'maplibre:paint-overrides',
        message:
          'raster paint overrides (raster-resampling, raster-hue-rotate, raster-contrast …) have ' +
          'no deck.gl BitmapLayer equivalent; only opacity is applied.'
      });
    }

    // Interaction fields vs what this delivery can pick. deck.gl picks
    // features, not pixels: BitmapLayer tiles (raster, COG) are not pickable,
    // so `highlight` there is reported `approximated` as the spec requires,
    // and `tooltip`/`popup` on imagery are ignored per the spec.
    const li = layerInteraction(layer);
    if (layer.popup?.trigger === 'hover') {
      diagnostics.push({
        scope: layer.id,
        kind: 'loaded',
        construct: 'popup.trigger',
        message:
          '`popup.trigger` was removed from the spec; `trigger: "hover"` is read as the legacy ' +
          'alias for a `tooltip`. Publishers MUST NOT write it (this exporter never does).'
      });
    }
    const picksFeatures = resolved.kind === 'features' || resolved.kind === 'vector-tiles';
    if (!picksFeatures && resolved.kind !== 'unsupported') {
      if (li.highlight) {
        diagnostics.push({
          scope: layer.id,
          kind: 'approximated',
          construct: 'highlight',
          message:
            `\`highlight\` is set but the \`${delivery.type}\` delivery renders imagery tiles, ` +
            'which deck.gl cannot pick per-feature; no highlight is shown.'
        });
      }
      if (li.tooltip || li.popup) {
        diagnostics.push({
          scope: layer.id,
          kind: 'loaded',
          construct: li.tooltip ? 'tooltip' : 'popup',
          message:
            `\`${li.tooltip ? 'tooltip' : 'popup'}\` is ignored: the \`${delivery.type}\` ` +
            'delivery renders imagery, with no features to pick.'
        });
      }
    }

    prepared.push({
      layer,
      resolved,
      styleLayers,
      visible: visibility.get(layer.id) ?? true
    });
  }

  /*
   * ---- terrain, now that we know what deck.gl will draw ----
   *
   * MapLibre can raise the basemap onto a DEM mesh, but deck.gl draws every
   * overlay at elevation 0 and has no way to drape onto that mesh. Measured
   * here: with terrain on over the Alps at pitch 60, the mesh stands kilometres
   * above the overlays and hides all of them; nothing the overlay props can say
   * (depth test, billboarding, extensions) puts them back where they belong,
   * because the positions themselves are at sea level. Flat and faithful beats
   * 3D with the document's own layers missing.
   *
   * So terrain is applied only when deck.gl has nothing to bury: a document
   * with no drawable overlay gets its 3D basemap in full.
   */
  if (terrain) {
    const t = terrain as { source: Record<string, unknown>; exaggeration?: number };
    const drawn = prepared.filter((p) => p.visible && p.resolved.kind !== 'unsupported');
    if (drawn.length === 0) {
      if (!map.getSource('cng-terrain-dem')) map.addSource('cng-terrain-dem', t.source as never);
      map.setTerrain({ source: 'cng-terrain-dem', exaggeration: t.exaggeration ?? 1 });
      diagnostics.push({
        scope: 'map',
        kind: 'loaded',
        construct: 'maplibre:terrain',
        message:
          'terrain is applied to the MapLibre basemap. This document has no overlay for ' +
          'deck.gl to draw, so there is nothing the mesh can hide.'
      });
    } else {
      diagnostics.push({
        scope: 'map',
        kind: 'approximated',
        construct: 'maplibre:terrain',
        message:
          'the basemap is drawn flat: terrain is not enabled. deck.gl draws every overlay at ' +
          'elevation 0 and cannot drape onto MapLibre`s DEM mesh, so with terrain on the raised ' +
          'basemap hides them. Measured here over the Alps at pitch 60: every overlay gone. ' +
          'This client keeps the document`s layers and drops the 3D; the basemap is the ' +
          'authored one, flat. A document with no overlays does get the terrain.'
      });
    }
  }

  // The basemap is drawn by MapLibre, outside deck.gl's picking pass, and
  // this implementation does not wire a queryRenderedFeatures path for it.
  if (doc.basemap && layerInteraction(doc.basemap).tooltip) {
    diagnostics.push({
      scope: 'basemap',
      kind: 'approximated',
      construct: 'tooltip',
      message:
        'the basemap declares a `tooltip`, but the basemap is rendered by MapLibre outside ' +
        "deck.gl's picking pass; no hover tooltip is shown for basemap features."
    });
  }

  /* ---- step 4: camera and limits ---- */
  const view: ResolvedView = defaultView(doc);
  /*
   * Limits first, and the previous document's limits cleared before them:
   * MapLibre keeps `maxBounds` and the zoom range across a `setStyle`, so a
   * document with a tight `extent` would otherwise hold the camera over its
   * own corner of the world for every document opened after it. They are set
   * *before* the move so that the move's destination is already legal — and
   * so a flight is bent by this document's limits, not the last one's.
   */
  map.setMaxBounds(null);
  map.setMinZoom(null);
  map.setMaxZoom(null);
  if (doc.extent?.bbox) {
    const b = doc.extent.bbox;
    const [w, s, e, n] =
      b.length === 6 ? [b[0], b[1], b[3], b[4]] : [b[0], b[1], b[2], b[3]];
    map.setMaxBounds([
      [w, s],
      [e, n]
    ]);
  }
  // `extent.zoom_range` is `[min, max]` both inclusive, matching MapLibre's
  // own map minZoom/maxZoom; the legacy `extent.minzoom`/`maxzoom` spelling
  // is read as an alias (and never written back — see `exportMapDocument`).
  const zoomRange = extentZoomRange(doc.extent);
  if (zoomRange.min !== undefined) map.setMinZoom(zoomRange.min);
  if (zoomRange.max !== undefined) map.setMaxZoom(zoomRange.max);

  /*
   * The move itself. `flyTo` is started here, before the overlays are built
   * in step 5, so the new layers load while the camera is in the air.
   */
  const target = {
    center: view.center,
    zoom: view.zoom,
    bearing: view.bearing ?? 0,
    pitch: view.pitch ?? 0
  };
  const move = planCameraMove(currentCamera(map), target, {
    camera: options.camera,
    reducedMotion: prefersReducedMotion()
  });
  if (move === 'fly') {
    // `essential: true` keeps the flight for readers whose reduced-motion
    // preference we have already honoured by not getting here.
    map.flyTo({ ...target, essential: true, ...options.flyOptions });
  } else {
    map.jumpTo(target);
  }
  const projCode = projectionCode(doc.projection);
  if (projCode !== 'EPSG:3857') {
    diagnostics.push({
      scope: 'map',
      kind: 'approximated',
      construct: 'projection',
      message:
        `projection "${projCode}" is not EPSG:3857. Both MapLibre and deck.gl's ` +
        'MapboxOverlay use a Web Mercator camera, so the content is presented in Web Mercator.'
    });
  }

  // `interaction`: gesture switches, honoured through MapLibre's handlers
  // (which drive the camera for the interleaved deck.gl overlay too).
  const plan = interactionPlan(doc.interaction);
  diagnostics.push(...plan.diagnostics);
  const toggle = (h: { enable(): void; disable(): void }, on: boolean): void =>
    on ? h.enable() : h.disable();
  toggle(map.scrollZoom, plan.scrollZoom);
  toggle(map.dragPan, plan.dragPan);
  toggle(map.dragRotate, plan.dragRotate);
  toggle(map.keyboard, plan.keyboard);
  toggle(map.touchZoomRotate, plan.touchZoomRotate);
  if (plan.touchZoomRotate && !plan.touchRotation) map.touchZoomRotate.disableRotation();

  /* ---- the overlay, and the zoom-dependency rebuild loop ---- */
  const overlay = new MapboxOverlay({
    interleaved,
    layers: []
  });

  const onClick = (info: unknown, layer: MapLayer): void => {
    options.onPopup?.(formatPopup(info, layer, layerInteraction(layer).popup));
  };
  const onHover = (info: unknown, layer: MapLayer): void => {
    options.onTooltip?.(formatPopup(info, layer, layerInteraction(layer).tooltip));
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
        onHover
      })
    });
  };

  adaptOverlayToMapLibre6(map);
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
    attribution: doc.attribution,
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

/** Where the camera is now, in `planCameraMove`'s shape. */
function currentCamera(map: MapLibreMap): CameraState {
  const { lng, lat } = map.getCenter();
  return {
    center: [lng, lat],
    zoom: map.getZoom(),
    bearing: map.getBearing(),
    pitch: map.getPitch()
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

/**
 * Build a Popup Object's rows from a deck.gl picking info. `popup` is the
 * Popup-shaped field to read (`popup` or `tooltip`); it defaults to the
 * layer's effective click popup (legacy `trigger: "hover"` applied).
 */
export function formatPopup(
  info: unknown,
  layer: MapLayer,
  popup: Popup | undefined = layerInteraction(layer).popup
): PopupContent | null {
  const i = info as { object?: Feature; coordinate?: [number, number] } | null;
  if (!i?.object || !popup) return null;
  const props = (i.object.properties ?? {}) as Record<string, unknown>;
  const rows = popup.attributes.map((name) => [name, props[name]] as [string, unknown]);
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
