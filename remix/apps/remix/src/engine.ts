// The map engine: the spec's "Rendering a map document" algorithm, run.
//
// Step 1 (basemap + label boundary) builds the MapLibre style. Steps 2–3
// (overlays, slots, groups) are two LayerManagers — one anchored below the
// label boundary, one above everything — fed from the render plan. Steps 4–5
// (camera, limits, UI) are the engine's own.
//
// Two LayerManagers rather than one because a manager has exactly one anchor,
// and the spec has two slots. A sentinel style layer is inserted AT the label
// boundary so the two stacks can never interleave, even on a basemap with no
// symbol layer at all (where "below the labels" and "above the labels" would
// otherwise both mean "on top").

import maplibregl, { type Map as MapLibreMap, type StyleSpecification } from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import { LayerManager, type LayerEntry } from '@cngeo/maplibre';
import {
  actOnFailure,
  buildRenderPlan,
  canvasToThumbnail,
  FLY_MAX_DURATION_MS,
  planCameraTransition,
  chooseDelivery,
  cogRenderParams,
  deliveryAfter,
  failureReason,
  labelBoundary,
  layerAsDelivered,
  withDelivery,
  THUMBNAIL_HEIGHT,
  THUMBNAIL_WIDTH,
  type ThumbnailOptions,
  type Delivery,
  type Source,
  type SourceType,
  SOURCE_TYPES,
  mergeGlyphs,
  mergeSprites,
  type Layer,
  type MapDocument,
  type PlanEntry,
  type RenderPlan,
  type ResolvedView,
  type SpriteRef,
  type StyleLayer,
  type Unknown,
} from '@cng-map-remix/map-doc';
import { cngMapRenderer, providePayload, revokePayload, type CngPayload } from './renderer.ts';
import { resolveSource, sourceIdFor, unreadableReason } from './sources.ts';
import { cogRenderer } from './cog-renderer.ts';

export const LABEL_BOUNDARY_ID = 'cngmap-label-boundary';
const BOUNDARY_SOURCE = 'cngmap-label-boundary-src';
/** The raster-dem source `maplibre:terrain` adds; the name is this client's. */
const TERRAIN_SOURCE = 'cngmap-terrain-dem';
const FALLBACK_GLYPHS = 'https://tiles.portolan-sdi.org/basemaps/fonts/{fontstack}/{range}.pbf';

/**
 * Every source type this client can draw. A type missing here is why an
 * `alternates` entry would be taken instead — and why a layer with no usable
 * delivery says so rather than failing quietly.
 */
const DRAWABLE: readonly SourceType[] = [
  'pmtiles',
  'tilejson',
  'xyz',
  'ogc-tiles',
  'cog',
  'geojson',
  'geoparquet',
  'flatgeobuf',
  'wms',
  'wmts',
  'maplibre-style',
  // `local` is deliberately absent: the data is not in the document, so a
  // local delivery can never be drawn — the layer is reported instead.
];

/**
 * Whether this client can draw a delivery. Not a test on the type alone:
 * "**'Support' is not binary**: a client SHOULD take the first delivery it
 * renders *natively*, skipping ones it could only degrade" — a `wmts` entry
 * with no `template` is a type this client draws and a delivery it cannot, so
 * a plain `xyz` alternate of the same tiles is taken in its place.
 */
const SUPPORTED_DELIVERY = (source: Source): boolean => DRAWABLE.includes(source.type) && unreadableReason(source) === undefined;

/**
 * Why a layer is `skipped` — "not drawn and not attempted", a fact about this
 * client rather than about the server. The spec is explicit that none of these
 * may fail the document: "a client that does not support a source type SHOULD
 * skip the layer and inform the user, and MUST NOT fail the whole map".
 */
function skipReason(source: Source): string {
  if (source.type === 'local') {
    // "A client opening a document that contains one reports the layer skipped
    // with `name` as the reason, so the reader is told *which* file is missing."
    return `Not drawn: the document does not carry this layer's data. The reader must supply “${String((source as { name?: unknown }).name ?? 'a local file')}”.`;
  }
  const unreadable = unreadableReason(source);
  if (unreadable) return `Not drawn: ${unreadable}.`;
  if (!SOURCE_TYPES.includes(source.type)) return `Not drawn: “${String(source.type)}” is not a source type this client knows.`;
  return `Not drawn: this client cannot read a ${source.type} source, and no alternate delivery is offered.`;
}

/** maplibre-gl's own type is stricter than the declaration @cngeo needs. */
const addProtocol = maplibregl.addProtocol as unknown as (name: string, handler: unknown) => void;

let protocolRegistered = false;
function registerPmtiles(): void {
  if (protocolRegistered) return;
  const protocol = new Protocol();
  maplibregl.addProtocol('pmtiles', protocol.tile);
  protocolRegistered = true;
}

/** A cache of fetched stylesheets, shared across layers and reloads. */
const STYLE_CACHE = new Map<string, Promise<Unknown>>();

export async function fetchStyleDoc(url: string): Promise<Unknown> {
  let pending = STYLE_CACHE.get(url);
  if (!pending) {
    pending = (async () => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.json()) as Unknown;
    })();
    STYLE_CACHE.set(url, pending);
  }
  return pending;
}

export interface LayerStatus {
  id: string;
  /** `skipped` is a layer this client never attempted, with the reason in `message`. */
  status: 'loading' | 'ready' | 'error' | 'skipped';
  message?: string;
  featureCount?: number;
  bbox?: [number, number, number, number];
  /** The style layers the layer actually bound, for the style editor. */
  styleLayers?: StyleLayer[];
  /** The delivery drawn, when it is not the canonical source. */
  delivery?: Delivery;
}

/** What the cursor is over, for the `tooltip` field (shown on hover). */
export interface FeatureHover {
  layer: Layer;
  properties: Record<string, unknown>;
  lngLat: [number, number];
  /** Stable while the cursor stays on one feature, so a UI can skip re-rendering. */
  key: string;
}

export interface EngineEvents {
  onStatus?: (statuses: Map<string, LayerStatus>) => void;
  onWarnings?: (warnings: string[]) => void;
  onViewChange?: (view: { center: [number, number]; zoom: number; bearing: number; pitch: number }) => void;
  onFeatureClick?: (layer: Layer, properties: Record<string, unknown>, lngLat: [number, number]) => void;
  /** Fired as the cursor moves over a layer with a `tooltip`; `null` when it leaves. */
  onFeatureHover?: (hover: FeatureHover | null) => void;
}

let engineSeq = 0;

/**
 * A compact attribution control that starts (and stays) collapsed to the "i"
 * button until the person opens it themselves.
 *
 * MapLibre's own compact control auto-expands: `_updateCompact` adds
 * `maplibregl-compact-show` whenever attributions go from none to some — which
 * happens every time a map document loads, and with 9+ attribution strings the
 * expanded bar covers the bottom of the map. The expand/collapse internals are
 * private, so this patches the two instance-property handlers before
 * `addControl` registers them as listeners: the toggle wrapper records whether
 * the person opened it, and the update wrapper re-collapses after any
 * automatic expansion they didn't ask for.
 */
function makeCollapsedAttribution(): maplibregl.AttributionControl {
  const control = new maplibregl.AttributionControl({ compact: true });
  const patched = control as unknown as {
    _container: HTMLElement;
    _toggleAttribution: () => void;
    _updateCompact: () => void;
  };
  let openedByUser = false;
  const toggle = patched._toggleAttribution;
  patched._toggleAttribution = () => {
    toggle();
    openedByUser = patched._container.classList.contains('maplibregl-compact-show');
  };
  const update = patched._updateCompact;
  patched._updateCompact = () => {
    update();
    if (!openedByUser && patched._container.classList.contains('maplibregl-compact')) {
      patched._container.classList.remove('maplibregl-compact-show');
      patched._container.setAttribute('open', '');
    }
  };
  return control;
}

export class MapEngine {
  readonly map: MapLibreMap;
  private readonly seq = ++engineSeq;
  private readonly payloadKeys = new Set<string>();
  private below: LayerManager | null = null;
  private above: LayerManager | null = null;
  private plan: RenderPlan | null = null;
  private doc: MapDocument | null = null;
  private readonly statuses = new Map<string, LayerStatus>();
  private readonly events: EngineEvents;
  private styleEpoch = 0;
  /** Layer ids whose effective visibility the zoom range currently suppresses. */
  private readonly zoomHidden = new Set<string>();
  /** Which delivery of each layer is on the map, for the panel to show. */
  private readonly deliveries = new Map<string, Delivery>();
  /** The delivery each layer is currently attempting, so a failure knows what to walk on from. */
  private readonly attempts = new Map<string, { entry: PlanEntry; manager: LayerManager; epoch: number; delivery: Delivery }>();
  /** The delivery position a layer has already failed over FROM, so one failure is acted on once. */
  private readonly failedOver = new Map<string, number>();
  /** The engine's own "drawn, but not as authored" sentences, kept apart from the renderer's. */
  private readonly approximations = new Map<string, string>();
  /** The feature currently holding `feature-state` hover, for `highlight`. */
  private hoverTarget: { source: string; sourceLayer?: string; id: string | number } | null = null;
  /** The feature the tooltip is on, so the event only fires on change or move. */
  private hoverKey: string | null = null;
  /** Layers already reported approximated because a hovered feature had no id. */
  private readonly highlightApproximated = new Set<string>();
  /**
   * Whether a document's camera has been applied on this engine. The first
   * application is the document opening, and may fly; every later one is an
   * edit re-render, and keeps the jump.
   */
  private hasApplied = false;

  constructor(container: HTMLElement, events: EngineEvents = {}, initialView?: ResolvedView) {
    registerPmtiles();
    this.events = events;
    this.map = new maplibregl.Map({
      container,
      style: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#dfe3e8' } }], glyphs: FALLBACK_GLYPHS },
      // A new engine for a new document starts where the old one was looking,
      // so the opening flight leaves from there rather than from the world.
      center: initialView?.center ?? [0, 20],
      zoom: initialView?.zoom ?? 1,
      bearing: initialView?.bearing ?? 0,
      pitch: initialView?.pitch ?? 0,
      attributionControl: false,
      hash: false,
      // MapLibre's default maxPitch (60) would clamp an authored view before
      // the document is even read; terrain documents routinely pitch past it.
      maxPitch: 85,
      // The spec's `thumbnail` wants a picture of the map, and a WebGL canvas
      // is blank by the time `toDataURL` runs unless the drawing buffer is
      // kept (MapLibre 5 puts it under canvasContextAttributes). Measured on the bundled samples: no visible frame-rate change,
      // ~10 MB more GPU memory for a 1500x750 canvas. Worth it for a gallery
      // whose whole point is recognisable cards.
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });
    this.map.addControl(makeCollapsedAttribution(), 'bottom-right');
    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    this.map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    this.map.on('moveend', () => this.emitView());
    this.map.on('zoom', () => this.applyZoomRanges());
    this.map.on('click', (event) => this.handleClick(event.lngLat.lng, event.lngLat.lat, event.point));
    // `tooltip` and `highlight` are hover behaviors; "touch-only clients
    // ignore" them, which `(hover: none)` is the honest test for.
    const canHover = typeof matchMedia !== 'function' || !matchMedia('(hover: none)').matches;
    if (canHover) {
      this.map.on('mousemove', (event) => this.handleHover(event.point, [event.lngLat.lng, event.lngLat.lat]));
      this.map.on('mouseout', () => this.clearHover());
    }
    // A debugging affordance: the live MapLibre map, for the console.
    (globalThis as unknown as { cngMap?: MapLibreMap }).cngMap = this.map;
  }

  private emitView(): void {
    const center = this.map.getCenter();
    this.events.onViewChange?.({
      center: [Number(center.lng.toFixed(6)), Number(center.lat.toFixed(6))],
      zoom: Number(this.map.getZoom().toFixed(2)),
      bearing: Number(this.map.getBearing().toFixed(1)),
      pitch: Number(this.map.getPitch().toFixed(1)),
    });
  }

  /** Render a document from scratch. */
  async render(doc: MapDocument): Promise<void> {
    const epoch = ++this.styleEpoch;
    this.doc = doc;
    this.plan = buildRenderPlan(doc);
    this.statuses.clear();
    this.zoomHidden.clear();
    this.deliveries.clear();
    this.attempts.clear();
    this.failedOver.clear();
    this.approximations.clear();
    this.hoverTarget = null;
    this.hoverKey = null;
    this.highlightApproximated.clear();

    const style = await this.buildStyle(doc, this.plan);
    if (epoch !== this.styleEpoch) return;

    this.below?.destroy();
    this.above?.destroy();
    this.below = null;
    this.above = null;

    await new Promise<void>((resolve) => {
      const done = (): void => resolve();
      this.map.once('styledata', done);
      this.map.setStyle(style, { diff: false });
    });
    if (epoch !== this.styleEpoch) return;
    this.ensureBoundary();

    const renderers = { geojson: cngMapRenderer, cog: cogRenderer };
    this.below = new LayerManager(this.map, { beforeId: LABEL_BOUNDARY_ID, renderers, addProtocol });
    this.above = new LayerManager(this.map, { beforeId: null, renderers, addProtocol });
    for (const manager of [this.below, this.above]) {
      manager.on('change', () => this.syncStatuses());
      manager.on('error', (payload) => {
        this.syncStatuses();
        // A `cog` that deck.gl cannot open, a tile request that 403s: the
        // failure arrives long after `add()` resolved, so failover is driven
        // from the event rather than from the call.
        void this.failOver(payload.id, payload.error?.message);
      });
    }

    this.applyCamera(this.plan);
    this.events.onWarnings?.([...this.plan.warnings, ...this.extensionNotes, ...this.applyInteraction(doc.interaction)]);

    // Bottom to top, inside each slot, so the manager's own order matches.
    for (const entry of this.plan.below) await this.addEntry(entry, this.below, epoch);
    for (const entry of this.plan.above) await this.addEntry(entry, this.above, epoch);
    this.applyZoomRanges();
    if (epoch === this.styleEpoch && this.pendingTerrain) {
      this.withShadesHidden(() => this.map.setTerrain(this.pendingTerrain as never));
    }
  }

  /**
   * Step 1: resolve the basemap, and decide the document-wide glyphs and
   * sprites, which MapLibre only lets a client set when the style is created.
   */
  private async buildStyle(doc: MapDocument, plan: RenderPlan): Promise<StyleSpecification> {
    const layerStyles = await Promise.all(
      plan.entries.map(async (entry) => {
        const href = entry.layer.style?.href;
        if (!href || !entry.styleable) return undefined;
        try {
          return await fetchStyleDoc(href);
        } catch {
          return undefined;
        }
      }),
    );

    let style: StyleSpecification;
    let basemapGlyphs: string | undefined;
    let basemapSprite: string | SpriteRef[] | undefined;

    const basemap = doc.basemap;
    if (basemap?.source.type === 'maplibre-style') {
      const sheet = (await fetchStyleDoc(basemap.source.href as string)) as Record<string, unknown>;
      // "load the style whole (its center/zoom/bearing/pitch/terrain/sky/light
      // are ignored; everything else applies)".
      const { center: _c, zoom: _z, bearing: _b, pitch: _p, terrain: _t, sky: _s, light: _l, ...rest } = sheet;
      style = rest as unknown as StyleSpecification;
      basemapGlyphs = typeof sheet['glyphs'] === 'string' ? (sheet['glyphs'] as string) : undefined;
      basemapSprite = sheet['sprite'] as string | SpriteRef[] | undefined;
    } else if (basemap) {
      style = await this.synthesizeBasemapStyle(basemap);
    } else {
      style = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#dfe3e8' } }] } as StyleSpecification;
    }

    const glyphs = mergeGlyphs(basemapGlyphs, layerStyles.map((s) => (typeof s?.['glyphs'] === 'string' ? (s['glyphs'] as string) : undefined)));
    style.glyphs = glyphs ?? FALLBACK_GLYPHS;

    const layerSprites = plan.entries
      .map((entry, i) => {
        const sprite = layerStyles[i]?.['sprite'] as string | SpriteRef[] | undefined;
        return sprite ? { layerId: entry.layer.id, sprite } : undefined;
      })
      .filter((s): s is { layerId: string; sprite: string | SpriteRef[] } => s !== undefined);
    const sprite = mergeSprites(basemapSprite, layerSprites);
    if (sprite) style.sprite = sprite as NonNullable<StyleSpecification['sprite']>;
    else delete style.sprite;

    // Remember which layers need their icon names namespaced.
    this.spriteOwners = new Set(layerSprites.length > 1 || basemapSprite ? layerSprites.map((s) => s.layerId) : []);
    this.layerStyleDocs = new Map(plan.entries.map((entry, i) => [entry.layer.id, layerStyles[i]]));
    this.extensionNotes = this.applyMapLibreExtension(doc, style, plan);
    return style;
  }

  private spriteOwners = new Set<string>();
  private layerStyleDocs = new Map<string, Unknown | undefined>();
  /** Map-level notes from the maplibre: vendor extension, for the warnings channel. */
  private extensionNotes: string[] = [];

  /**
   * The `maplibre:` vendor extension's map-level fields — terrain, sky, light,
   * projection (the globe), transition — written into the style itself rather
   * than set on the live map, so every re-render (a document switch, a basemap
   * switch) rebuilds them with the style, and a document without them clears
   * them the same way.
   *
   * A basemap stylesheet's own terrain/sky/light were already stripped when
   * the style was loaded, so the document's values are the only ones here.
   */
  private applyMapLibreExtension(doc: MapDocument, style: StyleSpecification, plan: RenderPlan): string[] {
    const notes: string[] = [];
    const obj = (value: unknown): Record<string, unknown> | undefined =>
      value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    const sky = obj(doc['maplibre:sky']);
    if (sky) style.sky = sky as never;
    const light = obj(doc['maplibre:light']);
    if (light) style.light = light as never;
    const transition = obj(doc['maplibre:transition']);
    if (transition) style.transition = transition as never;
    const projection = obj(doc['maplibre:projection']);
    if (projection) style.projection = projection as never;

    // Terrain is NOT written into the style: MapLibre 5 renders every frame
    // black when terrain starts against a style that holds a visible
    // hillshade layer, and it drops every layer added after terrain starts.
    // So the style only carries the raster-dem source, and render() turns
    // terrain on once the document's layers are on the map.
    let terrainOn = false;
    this.pendingTerrain = null;
    const terrain = obj(doc['maplibre:terrain']);
    if (terrain) {
      const source = obj(terrain['source']);
      if (source) {
        style.sources = style.sources ?? {};
        style.sources[TERRAIN_SOURCE] = { ...source, type: 'raster-dem' } as never;
        const exaggeration = typeof terrain['exaggeration'] === 'number' ? terrain['exaggeration'] : 1;
        this.pendingTerrain = { source: TERRAIN_SOURCE, exaggeration };
        terrainOn = true;
      } else {
        notes.push('Approximated: maplibre:terrain has no source object, so terrain stays off.');
      }
    }

    // MapLibre 5 does not drape terrain on the globe: both set at once render
    // the camera lifted but every tile flat (verified against this sample).
    // Terrain is the visible half of the request, so it wins.
    if (terrainOn && projection?.['type'] === 'globe') {
      delete (style as { projection?: unknown }).projection;
      notes.push('Approximated: this MapLibre build cannot drape terrain on the globe, so the globe projection is dropped in favor of terrain.');
    }

    // The extension is explicit that terrain affects the basemap only and that
    // overlay draping is renderer-defined. MapLibre drapes its own style
    // layers, which is every overlay this engine merges in; the exception is a
    // cog, composited by deck.gl, whose camera follows neither terrain nor the
    // globe.
    const globe = projection?.['type'] === 'globe' && !terrainOn;
    if (terrainOn || globe) {
      const cause = [terrainOn ? 'terrain' : undefined, globe ? 'the globe projection' : undefined].filter(Boolean).join(' and ');
      for (const entry of plan.entries) {
        if (entry.layer.source.type !== 'cog') continue;
        this.approximations.set(entry.layer.id, `Approximated: this layer is composited by deck.gl, which does not follow ${cause}; it may sit offset from the draped basemap.`);
      }
    }
    if (plan.entries.some((entry) => obj(entry.layer['maplibre:paint-overrides']))) {
      notes.push('Approximated: maplibre:paint-overrides is carried, not applied, by this client.');
    }
    return notes;
  }

  /** A minimal style around a non-`maplibre-style` basemap source. */
  private async synthesizeBasemapStyle(basemap: Layer): Promise<StyleSpecification> {
    const sourceId = sourceIdFor(basemap.id);
    try {
      const resolved = await resolveSource(basemap, sourceId);
      if (resolved.shape === 'raster' || resolved.shape === 'vector') {
        return {
          version: 8,
          sources: { [sourceId]: resolved.def as never },
          layers:
            resolved.shape === 'raster'
              ? [{ id: `${basemap.id}:raster`, type: 'raster', source: sourceId, paint: { 'raster-opacity': basemap.opacity ?? 1 } }]
              : [{ id: 'bg', type: 'background', paint: { 'background-color': '#dfe3e8' } }],
        } as unknown as StyleSpecification;
      }
    } catch (cause) {
      this.events.onWarnings?.([`The basemap could not be loaded: ${(cause as Error).message}`]);
    }
    return { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#dfe3e8' } }] } as StyleSpecification;
  }

  /**
   * Insert the sentinel at the label boundary: the first `symbol` layer whose
   * layout has a `text-field`, falling back to the first `symbol` layer, else
   * the end of the basemap's layers.
   */
  private ensureBoundary(): void {
    if (this.map.getLayer(LABEL_BOUNDARY_ID)) return;
    const layers = (this.map.getStyle().layers ?? []) as unknown as StyleLayer[];
    const at = labelBoundary(layers);
    const before = at < layers.length ? layers[at]?.id : undefined;
    if (!this.map.getSource(BOUNDARY_SOURCE)) {
      this.map.addSource(BOUNDARY_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    }
    this.map.addLayer({ id: LABEL_BOUNDARY_ID, type: 'symbol', source: BOUNDARY_SOURCE, layout: { visibility: 'none' } }, before);
  }

  private async addEntry(entry: PlanEntry, manager: LayerManager, epoch: number): Promise<void> {
    if (epoch !== this.styleEpoch) return;
    // "Clients walk the containing source first, then `alternates` in order,
    // and use the first delivery they support … A client MUST render at most
    // one delivery per layer." Everything below this line sees one source.
    const delivery = chooseDelivery(entry.layer.source, SUPPORTED_DELIVERY);
    if (!delivery) {
      // `skipped`, not `failed`: nothing was attempted, and the two are
      // separate "because one is a fact about the client and the other a fact
      // about the server".
      this.statuses.set(entry.layer.id, { id: entry.layer.id, status: 'skipped', message: skipReason(entry.layer.source) });
      this.syncStatuses();
      return;
    }
    await this.attempt(entry, manager, epoch, delivery);
  }

  /**
   * Draw ONE delivery of one layer. Called again, with the next delivery, when
   * this one fails to load.
   *
   * @param index where the layer sits in the manager's stack, for a second
   *   attempt that has to go back in the same place rather than on top.
   */
  private async attempt(entry: PlanEntry, manager: LayerManager, epoch: number, delivery: Delivery, index?: number): Promise<void> {
    if (epoch !== this.styleEpoch) return;
    const layer = withDelivery(entry.layer, delivery);
    const at = typeof index === 'number' && index >= 0 ? { index } : {};
    this.deliveries.set(layer.id, delivery);
    this.attempts.set(layer.id, { entry, manager, epoch, delivery });
    this.statuses.set(layer.id, { id: layer.id, status: 'loading' });
    this.syncStatuses();

    const styleDoc = this.layerStyleDocs.get(layer.id);
    const styleHref = layer.style?.href;
    if (styleHref && !styleDoc && entry.styleable) {
      this.statuses.set(layer.id, { id: layer.id, status: 'loading', message: 'the referenced stylesheet could not be loaded; using the inline layers or a default' });
    }

    const payload: CngPayload = {
      layer,
      ...(styleDoc ? { styleDoc } : {}),
      ...(styleHref ? { styleUrl: styleHref } : {}),
      ...(this.spriteOwners.has(layer.id) ? { spriteId: layer.id } : {}),
      onResolved: (resolved) => {
        const current = this.statuses.get(layer.id) ?? { id: layer.id, status: 'loading' as const };
        this.statuses.set(layer.id, { ...current, ...resolved });
      },
    };

    // "A client that cannot honour one of the four [bidx, rescale, nodata,
    // resampling] MUST report the layer as approximated, naming it", and an
    // optional hint it cannot apply is reported the same way with the field
    // named. Dropping them quietly renders a black tile with no error. A
    // delivery only on the map because an earlier one failed says so here too.
    const approximations: string[] = [];
    const failover = this.approximations.get(layer.id);
    if (failover) approximations.push(failover);

    try {
      if (layer.source.type === 'cog') {
        // The render parameters ride along in `source`: `validateLayerSpec`
        // structuredClones it and keeps every key, and cog-renderer.ts reads
        // them back. `rescale` is what makes a >8-bit band visible at all.
        const render = cogRenderParams(layer.source);
        await manager.add(
          {
            spec: 'cng-layer/1.0',
            id: layer.id,
            title: layer.title ?? layer.id,
            kind: 'cog',
            source: {
              url: layer.source.href,
              ...(render.rescale ? { rescale: render.rescale } : {}),
              ...(render.nodata !== undefined ? { nodata: render.nodata } : {}),
              ...(render.colormapName ? { colormapName: render.colormapName } : {}),
            },
            attribution: layer.attribution ? [{ text: layer.attribution }] : [],
            ...(entry.layer.bbox?.length === 4 ? { bbox: entry.layer.bbox as [number, number, number, number] } : {}),
          },
          { visible: entry.visible, opacity: entry.opacity, ...at },
        );
        if (render.dropped.length) {
          approximations.push(`Approximated: this client draws the COG itself and cannot apply ${render.dropped.join(', ')}.`);
        }
        if (entry.layer.highlight === true) {
          // A COG is rendered imagery by the deck.gl renderer: there is no
          // feature under the cursor to indicate, so the layer is approximated.
          approximations.push('Highlight is approximated: a cog source delivers rendered imagery, with no features to indicate.');
        }
      } else {
        await manager.add(
          {
            spec: 'cng-layer/1.0',
            id: layer.id,
            title: layer.title ?? layer.id,
            kind: 'geojson',
            // `data` is what makes the spec valid to @cngeo/spec with no URL;
            // the renderer reads `cng` and never looks at it.
            source: { data: { type: 'FeatureCollection', features: [] }, cng: providePayload(this.payloadKey(layer.id), payload) },
            attribution: layer.attribution ? [{ text: layer.attribution }] : [],
          },
          { visible: entry.visible, opacity: entry.opacity, ...at },
        );
      }
      if (approximations.length) this.approximations.set(layer.id, approximations.join(' '));
      this.refreshTerrain();
      this.syncStatuses();
    } catch (cause) {
      const current = this.statuses.get(layer.id);
      this.statuses.set(layer.id, { ...(current ?? { id: layer.id }), id: layer.id, status: 'error', message: (cause as Error).message });
      this.syncStatuses();
      // A manager that marked the entry failed has already fired `error`, and
      // failover runs once per attempt — this covers the throws it never saw.
      await this.failOver(layer.id, (cause as Error).message);
    }
  }

  /**
   * One delivery failed to LOAD, which is a fact about the server rather than
   * about this client: "a client MAY fall back to a later delivery when the
   * chosen one fails to load". So walk on to the next delivery it can draw,
   * and report the layer `approximated` naming that delivery's purpose — the
   * reader is seeing something other than what the document asks for, and a
   * dead red layer would say nothing about why or about what replaced it.
   *
   * With nothing left to try, the failure stands and the layer reads `failed`.
   */
  private async failOver(id: string, message: string | undefined): Promise<void> {
    // Let the manager finish marking the entry before anything is removed.
    await Promise.resolve();
    const attempt = this.attempts.get(id);
    if (!attempt || attempt.epoch !== this.styleEpoch) return;
    // `add()` rejecting and the manager's `error` event are the same failure
    // reported twice. The first report acts; by the time its echo arrives the
    // NEXT delivery is already loading under this id, and acting again would
    // tear down a delivery that never failed (the ring-of-fire faults layer
    // lost its healthy pmtiles primary to the echo of the tilejson failure).
    // The manager's entry says which it is: only a recorded failure (status
    // `error`), or an attempt that never reached the list, is acted on.
    const listed = attempt.manager.list().find((e) => e.id === id);
    if (!actOnFailure(attempt.delivery, this.failedOver.get(id), listed?.status)) return;
    this.failedOver.set(id, attempt.delivery.position);
    const next = deliveryAfter(attempt.entry.layer.source, attempt.delivery, SUPPORTED_DELIVERY);
    if (!next) return;
    const index = attempt.manager.list().findIndex((e) => e.id === id);
    attempt.manager.remove(id);
    const which = next.canonical ? 'the canonical source' : `alternate ${next.position}`;
    this.approximations.set(
      id,
      `Approximated: the ${attempt.delivery.source.type} delivery could not be loaded (${failureReason(message, attempt.delivery.source.href)}) ` +
        `so this layer is drawn from ${which}, a ${next.source.type} the document marks “${next.purpose}”.`,
    );
    await this.attempt(attempt.entry, attempt.manager, attempt.epoch, next, index);
  }

  /**
   * MapLibre 5's terrain renders style layers to texture in precomputed
   * stacks; a layer added after terrain is enabled joins no stack and simply
   * does not draw. (The extension README's "every overlay vanishes" client
   * was this one.) Re-setting terrain rebuilds the stacks, so this runs when
   * a document layer lands on a map whose terrain is already on.
   */
  private refreshTerrain(): void {
    const terrain = this.map.getTerrain();
    if (!terrain) return;
    this.withShadesHidden(() => {
      this.map.setTerrain(null);
      this.map.setTerrain(terrain);
    });
  }

  /** The document's terrain, enabled by render() once its layers are on the map. */
  private pendingTerrain: { source: string; exaggeration: number } | null = null;

  /**
   * Run a terrain change with the hillshade layers hidden, revealing them
   * once the change has drawn. MapLibre 5 renders every frame black when
   * terrain (re)starts against a visible hillshade layer, wherever it sits
   * in the stack; a later visibility change does not rebuild the terrain's
   * render cache, so the shading composes correctly once revealed.
   */
  private withShadesHidden(change: () => void): void {
    const shades = ((this.map.getStyle().layers ?? []) as { id: string; type?: string }[])
      .filter((l) => l.type === 'hillshade')
      .map((l) => l.id)
      .filter((id) => this.map.getLayoutProperty(id, 'visibility') !== 'none');
    for (const id of shades) this.map.setLayoutProperty(id, 'visibility', 'none');
    change();
    if (shades.length) {
      const epoch = this.styleEpoch;
      this.map.once('idle', () => {
        if (epoch !== this.styleEpoch) return;
        for (const id of shades) {
          if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', 'visible');
        }
      });
    }
  }

  private syncStatuses(): void {
    const entries: LayerEntry[] = [...(this.below?.list() ?? []), ...(this.above?.list() ?? [])];
    for (const entry of entries) {
      const current = this.statuses.get(entry.id) ?? { id: entry.id, status: entry.status };
      this.statuses.set(entry.id, {
        ...current,
        id: entry.id,
        status: entry.status,
        // The renderer's own note and the engine's own approximations are two
        // halves of the same sentence, and neither may silence the other: a
        // COG that says "the viridis colormap is approximated" is also the COG
        // whose `bidx` this client dropped, or that is on the map at all only
        // because the canonical delivery failed.
        ...(() => {
          if (entry.error) return { message: entry.error.message };
          const message = [this.approximations.get(entry.id), entry.note].filter(Boolean).join(' ');
          return message ? { message } : {};
        })(),
        ...(() => {
          const delivery = this.deliveries.get(entry.id);
          return delivery && !delivery.canonical ? { delivery } : {};
        })(),
      });
    }
    this.events.onStatus?.(new Map(this.statuses));
  }

  /** Where the camera is right now, in the plan's own terms. */
  currentView(): ResolvedView {
    const center = this.map.getCenter();
    return {
      center: [center.lng, center.lat],
      zoom: this.map.getZoom(),
      bearing: this.map.getBearing(),
      pitch: this.map.getPitch(),
    };
  }

  private applyCamera(plan: RenderPlan): void {
    // "`bearing` and `pitch` apply to either form", so a fitted box keeps the
    // authored angles instead of snapping the camera back to north and nadir.
    const angles = {
      ...(plan.view.bearing !== undefined ? { bearing: plan.view.bearing } : {}),
      ...(plan.view.pitch !== undefined ? { pitch: plan.view.pitch } : {}),
    };
    // An authored `view.bbox` wins over `center`/`zoom`: fit it exactly.
    const fit = plan.fitBbox ?? (plan.viewIsDefault && plan.maxBounds ? plan.maxBounds : undefined);

    // Opening a document flies the camera there — zoom out, pan, zoom in,
    // covering the layers' own loading — from wherever the map is: the view
    // the previous document left (seeded through `initialView`), or the world
    // on a fresh page. Every later render of the same engine is an edit, not
    // an open, and keeps today's jump. Reduced motion and invisible deltas
    // jump too; the destination is identical either way.
    const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const target: ResolvedView | undefined = fit
      ? (() => {
          const camera = this.map.cameraForBounds([[fit[0], fit[1]], [fit[2], fit[3]]], { padding: 40, ...(plan.view.bearing !== undefined ? { bearing: plan.view.bearing } : {}) });
          if (!camera?.center || camera.zoom === undefined) return undefined;
          const center = maplibregl.LngLat.convert(camera.center);
          return { center: [center.lng, center.lat], zoom: camera.zoom, ...angles };
        })()
      : plan.view;
    const fly = !this.hasApplied && planCameraTransition(this.currentView(), target, { reducedMotion }) === 'fly';
    this.hasApplied = true;

    // The limits — `extent.bbox` as maxBounds, `extent.zoom_range` as
    // min/maxZoom ("the highest REACHABLE zoom, inclusive", MapLibre's own
    // `maxZoom` meaning). Applied before a jump, exactly as ever. A flight
    // applies them when it lands instead: setMaxBounds snaps the camera
    // inside the bounds immediately, which from across the world would teleport
    // the start of the very flight meant to replace that teleport. The
    // destination is the document's own view, which its own limits admit, so
    // landing inside them and then locking changes nothing visible.
    const applyLimits = (): void => {
      if (plan.maxBounds) this.map.setMaxBounds([[plan.maxBounds[0], plan.maxBounds[1]], [plan.maxBounds[2], plan.maxBounds[3]]]);
      else this.map.setMaxBounds(null);
      this.map.setMinZoom(plan.minZoom ?? 0);
      this.map.setMaxZoom(plan.maxZoom ?? 22);
    };
    if (!fly) {
      applyLimits();
      if (fit) {
        this.map.fitBounds([[fit[0], fit[1]], [fit[2], fit[3]]], { animate: false, padding: 40, ...angles });
      } else {
        this.map.jumpTo({ center: plan.view.center, zoom: plan.view.zoom, bearing: plan.view.bearing ?? 0, pitch: plan.view.pitch ?? 0 });
      }
      return;
    }

    // `moveend` fires when the flight lands — or when the reader interrupts
    // it, which also deserves the limits. A new document mid-flight bumps the
    // epoch, and its own applyCamera takes over.
    const epoch = this.styleEpoch;
    this.map.once('moveend', () => {
      if (epoch === this.styleEpoch) applyLimits();
    });
    if (fit) {
      this.map.fitBounds([[fit[0], fit[1]], [fit[2], fit[3]]], { padding: 40, maxDuration: FLY_MAX_DURATION_MS, ...angles });
    } else {
      this.map.flyTo({ center: plan.view.center, zoom: plan.view.zoom, bearing: plan.view.bearing ?? 0, pitch: plan.view.pitch ?? 0, maxDuration: FLY_MAX_DURATION_MS });
    }
  }

  /**
   * Step 4's last clause: "then `interaction` as gesture settings".
   *
   * Every field is a boolean and every default is `true`, so this only ever
   * disables. The one gesture MapLibre cannot separate is the pinch: zoom and
   * two-finger rotate are one handler, and rotation can be switched off within
   * it but zoom cannot — so `touch_zoom: false` with `touch_rotate: true` is
   * reported `approximated` at map level, which is what "a client that cannot
   * MAY ignore them, reporting `approximated` at map level" asks for.
   *
   * Returns the map-level notes, for the warnings channel.
   */
  private applyInteraction(interaction: MapDocument['interaction']): string[] {
    const notes: string[] = [];
    const on = (value: unknown): boolean => value !== false;
    const scrollZoom = on(interaction?.scroll_zoom);
    const dragPan = on(interaction?.drag_pan);
    const dragRotate = on(interaction?.drag_rotate);
    const touchZoom = on(interaction?.touch_zoom);
    const touchRotate = on(interaction?.touch_rotate);
    const keyboard = on(interaction?.keyboard);

    if (scrollZoom) this.map.scrollZoom.enable();
    else this.map.scrollZoom.disable();
    if (dragPan) this.map.dragPan.enable();
    else this.map.dragPan.disable();
    if (dragRotate) this.map.dragRotate.enable();
    else this.map.dragRotate.disable();
    if (keyboard) this.map.keyboard.enable();
    else this.map.keyboard.disable();

    if (!touchZoom) {
      this.map.touchZoomRotate.disable();
      if (touchRotate) notes.push('Approximated: this map asks for touch rotation without pinch zoom, which MapLibre draws from one handler; both are off.');
    } else {
      this.map.touchZoomRotate.enable();
      if (touchRotate) this.map.touchZoomRotate.enableRotation();
      else this.map.touchZoomRotate.disableRotation();
    }
    return notes;
  }

  /**
   * A Layer Object's `minzoom`/`maxzoom` apply to every layer, including the
   * ones deck.gl draws, which have no zoom range of their own. Style layers get
   * theirs at merge time; a COG's is enforced here by visibility.
   */
  private applyZoomRanges(): void {
    if (!this.plan) return;
    const zoom = this.map.getZoom();
    for (const entry of this.plan.entries) {
      if (entry.layer.source.type !== 'cog') continue;
      const below = entry.layer.minzoom !== undefined && zoom < entry.layer.minzoom;
      const above = entry.layer.maxzoom !== undefined && zoom >= entry.layer.maxzoom;
      const suppressed = below || above;
      const wasSuppressed = this.zoomHidden.has(entry.layer.id);
      if (suppressed === wasSuppressed) continue;
      if (suppressed) this.zoomHidden.add(entry.layer.id);
      else this.zoomHidden.delete(entry.layer.id);
      this.managerFor(entry).setVisible(entry.layer.id, entry.visible && !suppressed);
    }
  }

  private managerFor(entry: PlanEntry): LayerManager {
    const manager = entry.slot === 'above-labels' ? this.above : this.below;
    if (!manager) throw new Error('the engine has no layer manager yet');
    return manager;
  }

  setVisible(id: string, visible: boolean): void {
    const entry = this.plan?.entries.find((e) => e.layer.id === id);
    if (!entry) return;
    entry.visible = visible;
    this.managerFor(entry).setVisible(id, visible && !this.zoomHidden.has(id));
  }

  setOpacity(id: string, opacity: number): void {
    const entry = this.plan?.entries.find((e) => e.layer.id === id);
    if (!entry) return;
    entry.opacity = opacity;
    this.managerFor(entry).setOpacity(id, opacity);
  }

  /**
   * The ids of every MapLibre layer a document layer drew, for hit-testing.
   * The spec's RECOMMENDED namespacing (`<layer.id>:<style-layer.id>`) is what
   * makes this a prefix test.
   */
  /**
   * A small picture of the map as it is right now, as a data URI.
   *
   * `thumbnail` is "an absolute URL, a URL relative to the document, or a
   * `data:image/...` URI (the only option for a map that has no hosted home)"
   * — and a map made in this app has no hosted home.
   */
  async captureThumbnail(options: ThumbnailOptions = {}): Promise<string | undefined> {
    if (!this.map.loaded()) {
      await new Promise<void>((resolve) => {
        const done = (): void => resolve();
        this.map.once('idle', done);
        setTimeout(done, 4000);
      });
    }
    // Read inside a render callback, one more frame on: the buffer is full
    // there by contract, and anything added since the last idle is in it.
    return new Promise<string | undefined>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        const canvas = this.map.getCanvas();
        // A map whose container was torn down meanwhile has nothing to show.
        if (!canvas.isConnected) {
          resolve(undefined);
          return;
        }
        resolve(canvasToThumbnail(canvas, { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT, ...options }));
      };
      this.map.once('render', finish);
      setTimeout(finish, 500);
      this.map.triggerRepaint();
    });
  }

  /** Which delivery of a layer is actually drawn, once it has been added. */
  deliveryOf(id: string): Delivery | undefined {
    return this.deliveries.get(id);
  }

  styleLayerIdsFor(id: string): string[] {
    const all = (this.map.getStyle().layers ?? []) as { id: string }[];
    return all.map((l) => l.id).filter((layerId) => layerId.startsWith(`${id}:`));
  }

  private handleClick(lng: number, lat: number, point: { x: number; y: number }): void {
    if (!this.plan || !this.events.onFeatureClick) return;
    // Top-most first: the reader expects the layer they can see.
    for (const entry of [...this.plan.above, ...this.plan.below].reverse()) {
      const popup = entry.layer.popup;
      if (!popup || !entry.visible) continue;
      const ids = this.styleLayerIdsFor(entry.layer.id).filter((id) => !id.includes(':cng-highlight:') && this.map.getLayer(id));
      if (!ids.length) continue;
      // A few pixels of slack: a 2 px circle is unclickable on an exact point,
      // and the spec's `popup` is meant for readers, not for marksmen.
      const slack = 5;
      const box = [
        { x: point.x - slack, y: point.y - slack },
        { x: point.x + slack, y: point.y + slack },
      ];
      const hits = this.map.queryRenderedFeatures(box as never, { layers: ids });
      const feature = hits[0];
      if (!feature) continue;
      this.events.onFeatureClick(entry.layer, (feature.properties ?? {}) as Record<string, unknown>, [lng, lat]);
      return;
    }
  }

  /**
   * Hover, for the two Layer fields that depend on it: `tooltip` (same shape
   * as `popup`, shown on hover) and `highlight` (indicate the feature under
   * the cursor). Top-most layer first, one feature at a time.
   */
  private handleHover(point: { x: number; y: number }, lngLat: [number, number]): void {
    if (!this.plan) return;
    for (const entry of [...this.plan.above, ...this.plan.below].reverse()) {
      const wantsTooltip = entry.layer.tooltip !== undefined;
      const wantsHighlight = entry.layer.highlight === true;
      if ((!wantsTooltip && !wantsHighlight) || !entry.visible) continue;
      const ids = this.styleLayerIdsFor(entry.layer.id).filter((id) => !id.includes(':cng-highlight:') && this.map.getLayer(id));
      if (!ids.length) continue;
      const slack = 3;
      const box = [
        { x: point.x - slack, y: point.y - slack },
        { x: point.x + slack, y: point.y + slack },
      ];
      const feature = this.map.queryRenderedFeatures(box as never, { layers: ids })[0];
      if (!feature) continue;

      if (wantsHighlight) this.setHoverTarget(entry.layer.id, feature);
      else this.setHoverTarget(null);

      if (wantsTooltip && this.events.onFeatureHover) {
        const key = `${entry.layer.id}:${feature.id ?? JSON.stringify(feature.properties ?? {})}`;
        this.hoverKey = key;
        this.events.onFeatureHover({ layer: entry.layer, properties: (feature.properties ?? {}) as Record<string, unknown>, lngLat, key });
      } else if (this.hoverKey !== null) {
        this.hoverKey = null;
        this.events.onFeatureHover?.(null);
      }
      this.map.getCanvas().style.cursor = 'pointer';
      return;
    }
    this.clearHover();
  }

  /**
   * Move the `feature-state` hover flag to one feature, per the spec's
   * Feature identity section: stable ids are what make highlight reliable.
   * A feature with no id gets no state (the ids MapLibre could generate are
   * not the document's), and the layer is reported `approximated` instead —
   * except where the source already uses session-generated ids, which the
   * renderer reported when it made them.
   */
  private setHoverTarget(layerId: string | null, feature?: { id?: string | number | undefined; source: string; sourceLayer?: string | undefined }): void {
    const next =
      layerId !== null && feature && feature.id !== undefined
        ? { source: feature.source, ...(feature.sourceLayer ? { sourceLayer: feature.sourceLayer } : {}), id: feature.id }
        : null;
    if (layerId !== null && feature && feature.id === undefined && !this.highlightApproximated.has(layerId)) {
      this.highlightApproximated.add(layerId);
      const current = this.statuses.get(layerId) ?? { id: layerId, status: 'ready' as const };
      this.statuses.set(layerId, {
        ...current,
        message: 'Highlight is approximated: this data has no stable feature ids, so the feature under the cursor cannot be indicated.',
      });
      this.events.onStatus?.(new Map(this.statuses));
    }
    const previous = this.hoverTarget;
    if (previous && next && previous.source === next.source && previous.sourceLayer === next.sourceLayer && previous.id === next.id) return;
    if (previous && this.map.getSource(previous.source)) {
      this.map.removeFeatureState(previous as never, 'hover');
    }
    if (next) this.map.setFeatureState(next as never, { hover: true });
    this.hoverTarget = next;
  }

  private clearHover(): void {
    this.setHoverTarget(null);
    if (this.hoverKey !== null) {
      this.hoverKey = null;
      this.events.onFeatureHover?.(null);
    }
    this.map.getCanvas().style.cursor = '';
  }

  /** Re-render one layer in place, e.g. after a style edit. */
  async reloadLayer(id: string): Promise<void> {
    if (!this.plan || !this.doc) return;
    const entry = this.plan.entries.find((e) => e.layer.id === id);
    if (!entry) return;
    const manager = this.managerFor(entry);
    const position = (entry.slot === 'above-labels' ? this.plan.above : this.plan.below).findIndex((e) => e.layer.id === id);
    manager.remove(id);
    const styleHref = entry.layer.style?.href;
    if (styleHref) {
      try {
        this.layerStyleDocs.set(id, await fetchStyleDoc(styleHref));
      } catch {
        this.layerStyleDocs.set(id, undefined);
      }
    } else {
      this.layerStyleDocs.set(id, undefined);
    }
    const { layer: delivered, delivery } = layerAsDelivered(entry.layer, SUPPORTED_DELIVERY);
    if (delivery) this.deliveries.set(id, delivery);
    const payload: CngPayload = {
      layer: delivered,
      ...(this.layerStyleDocs.get(id) ? { styleDoc: this.layerStyleDocs.get(id) as Unknown } : {}),
      ...(styleHref ? { styleUrl: styleHref } : {}),
      ...(this.spriteOwners.has(id) ? { spriteId: id } : {}),
      onResolved: (resolved) => {
        const current = this.statuses.get(id) ?? { id, status: 'loading' as const };
        this.statuses.set(id, { ...current, ...resolved });
      },
    };
    try {
      await manager.add(
        {
          spec: 'cng-layer/1.0',
          id,
          title: entry.layer.title ?? id,
          kind: 'geojson',
          source: { data: { type: 'FeatureCollection', features: [] }, cng: providePayload(this.payloadKey(id), payload) },
          attribution: entry.layer.attribution ? [{ text: entry.layer.attribution }] : [],
        },
        { visible: entry.visible, opacity: entry.opacity, ...(position < 0 ? {} : { index: position }) },
      );
      this.refreshTerrain();
    } catch (cause) {
      this.statuses.set(id, { id, status: 'error', message: (cause as Error).message });
      this.syncStatuses();
    }
  }

  fitLayer(id: string): void {
    const bbox = this.statuses.get(id)?.bbox ?? (this.plan?.entries.find((e) => e.layer.id === id)?.layer.bbox?.slice(0, 4) as [number, number, number, number] | undefined);
    if (!bbox) return;
    this.map.fitBounds([[bbox[0], bbox[1]], [bbox[2], bbox[3]]], { animate: true, padding: 40 });
  }

  /** A process-wide key for one layer of this engine's document. */
  private payloadKey(id: string): string {
    const key = `${this.seq}:${id}`;
    this.payloadKeys.add(key);
    return key;
  }

  destroy(): void {
    this.below?.destroy();
    this.above?.destroy();
    for (const key of this.payloadKeys) revokePayload(key);
    this.payloadKeys.clear();
    this.map.remove();
  }
}
