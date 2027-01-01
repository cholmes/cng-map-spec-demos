/**
 * Turning translated style layers into deck.gl layer instances.
 *
 * One map Layer Object becomes one *or more* deck.gl layers: a MapLibre
 * style is a list of style layers, and each of those is a separate draw with
 * its own paint. For tiled sources the fan-out happens inside a single
 * `TileLayer`'s `renderSubLayers`, so one tile fetch feeds every style layer.
 */

import type { Layer } from '@deck.gl/core';
import { GeoJsonLayer, TextLayer, BitmapLayer } from '@deck.gl/layers';
import { TileLayer } from '@deck.gl/geo-layers';
import { COGLayer } from '@developmentseed/deck.gl-geotiff';
import { HeatmapLayer } from '@deck.gl/aggregation-layers';
import { PathStyleExtension, CollisionFilterExtension, ClipExtension } from '@deck.gl/extensions';
import type { Feature } from 'geojson';

import type { MapLayer, MapLibreStyleLayer } from './types.js';
import {
  activeAtZoom,
  attributeTriggers,
  materialize,
  translateStyleLayer,
  type TranslatedStyleLayer
} from './style/translate.js';
import { selectFeatures, tileBoundsWgs84, type ResolvedSource } from './sources/index.js';
import { layerInteraction } from './document.js';

export interface PreparedLayer {
  layer: MapLayer;
  resolved: ResolvedSource;
  styleLayers: TranslatedStyleLayer[];
  /** Resolved visibility, after exclusive-group enforcement and user toggles. */
  visible: boolean;
}

export interface BuildOptions {
  /** The live camera zoom. Drives constant (uniform) props and zoom windows. */
  zoom: number;
  /**
   * The quantised zoom that per-feature attributes are bound to. Defaults to
   * `zoom`, which is the faithful-but-ruinous setting.
   */
  attributeZoom?: number;
  /**
   * In interleaved mode, the MapLibre layer id that deck layers with
   * `slot: "below-labels"` are inserted before.
   */
  labelBoundaryLayerId?: string;
  interleaved: boolean;
  onClick?: (info: unknown, layer: MapLayer) => void;
  onHover?: (info: unknown, layer: MapLayer) => void;
}

const pathStyle = new PathStyleExtension({ dash: true, offset: true });
const collision = new CollisionFilterExtension();
/*
 * One instance for every tiled sublayer: `ClipExtension` keeps nothing of its
 * own per layer (`clipByInstance` is deduced into the *layer's* state), and
 * deck.gl compares `extensions` by identity, so sharing it keeps rebuilds free.
 */
const clip = new ClipExtension();

/* ------------------------------------------------------------------ *
 * Keeping `data` and `extensions` identical between rebuilds
 * ------------------------------------------------------------------ *
 *
 * deck.gl regenerates *every* GPU attribute of a layer — including the
 * triangulation of its polygons — when the `data` prop is not reference-equal
 * to the previous one. `selectFeatures` returns a brand-new array each call,
 * so a naive rebuild on every zoom step re-tessellates the whole feature set,
 * which for a file like UScounties.fgb is well over a second of blocked main
 * thread per step. These caches make a rebuild that selects the same features
 * hand back the same array, so deck.gl's diff sees nothing to do.
 *
 * Keyed on the *source* feature array, which is stable for a loaded file and
 * for a cached vector tile, and weak so that evicted tiles are collectable.
 */
interface SelectionEntry {
  attributeZoom: number;
  data: Feature[];
}
const selectionCache = new WeakMap<Feature[], Map<string, SelectionEntry>>();

/**
 * `selectFeatures`, memoised per (source array, style layer).
 *
 * Only a zoom-dependent `filter` can change the selection with the camera, so
 * only that case re-runs, and then only once per quantised zoom bucket.
 */
export function cachedSelectFeatures(
  source: Feature[],
  t: TranslatedStyleLayer,
  attributeZoom: number,
  prefilter?: (f: Feature) => boolean
): Feature[] {
  let perLayer = selectionCache.get(source);
  if (!perLayer) {
    perLayer = new Map();
    selectionCache.set(source, perLayer);
  }
  const hit = perLayer.get(t.id);
  if (hit && (!t.filterZoomDependent || hit.attributeZoom === attributeZoom)) return hit.data;

  const data = selectFeatures(
    prefilter ? source.filter(prefilter) : source,
    t.geometryTypes,
    t.filter,
    attributeZoom
  );
  // Reference stability beats a fresh array: if the selection is unchanged,
  // keep the old one so deck.gl's `data` diff stays a no-op.
  if (hit && sameFeatures(hit.data, data)) {
    hit.attributeZoom = attributeZoom;
    return hit.data;
  }
  perLayer.set(t.id, { attributeZoom, data });
  return data;
}

function sameFeatures(a: Feature[], b: Feature[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * `extensions` is compared by identity too, so hand back the same array —
 * one per style layer and per clipped/unclipped variant (tiled sublayers add
 * `ClipExtension`, untiled ones do not).
 */
const extensionsCache = new WeakMap<TranslatedStyleLayer, Map<string, unknown[]>>();

/*
 * TileLayer treats a new `getTileData` as a new way of fetching and drops its
 * tile cache, so a fresh arrow function per rebuild would re-download every
 * visible tile on every zoom step. One closure per prepared layer, forever.
 */
type TileFetch = (args: never) => unknown;
const tileFetchCache = new WeakMap<PreparedLayer, Map<string, TileFetch>>();

function stableClosure<F extends TileFetch>(p: PreparedLayer, key: string, make: () => F): F {
  let perLayer = tileFetchCache.get(p);
  if (!perLayer) {
    perLayer = new Map();
    tileFetchCache.set(p, perLayer);
  }
  const hit = perLayer.get(key);
  if (hit) return hit as F;
  const made = make();
  perLayer.set(key, made);
  return made;
}

/**
 * Translate a Layer Object's resolved style layers.
 *
 * The Layer Object's `visible` is deliberately *not* passed through to
 * `translateStyleLayer`: it is a dynamic, user-togglable state tracked on
 * `PreparedLayer.visible` (seeded by `initialVisibility`, flipped by
 * `setLayerVisible`). Baking it into the translated style layer's `visible`
 * — which only `layout.visibility: "none"` should set — made a layer that
 * started `visible: false` undrawable forever, because toggling flips the
 * PreparedLayer flag but the translation is never redone.
 */
export function prepareStyleLayers(layer: MapLayer, mlLayers: MapLibreStyleLayer[]): TranslatedStyleLayer[] {
  return mlLayers.map((sl) =>
    translateStyleLayer(sl, {
      layerId: layer.id,
      opacity: layer.opacity,
      paintOverrides: layer['maplibre:paint-overrides']
    })
  );
}

/** A Layer Object's own zoom window: minzoom inclusive, maxzoom exclusive. */
export function layerActiveAtZoom(layer: MapLayer, zoom: number): boolean {
  const min = layer.minzoom ?? 0;
  const max = layer.maxzoom ?? 25;
  return zoom >= min && zoom < max;
}

export function buildDeckLayers(prepared: PreparedLayer[], opts: BuildOptions): Layer[] {
  const out: Layer[] = [];
  for (const p of prepared) {
    if (!p.visible) continue;
    if (!layerActiveAtZoom(p.layer, opts.zoom)) continue;
    out.push(...buildOne(p, opts));
  }
  return out;
}

function slotProps(layer: MapLayer, opts: BuildOptions): Record<string, unknown> {
  if (!opts.interleaved) return {};
  const slot = layer.slot ?? 'below-labels';
  if (slot === 'above-labels' || !opts.labelBoundaryLayerId) return {};
  return { beforeId: opts.labelBoundaryLayerId };
}

/**
 * Picking props for a Layer Object. deck.gl picking costs a render pass into
 * the picking buffer (per pointer move when `onHover`/`autoHighlight` is on),
 * so `pickable` is enabled only for layers that declare `popup`, `tooltip` or
 * `highlight` — everything else stays off the picking pass entirely.
 *
 * `highlight` uses deck.gl's native `autoHighlight`; `tooltip` (and the
 * legacy `popup.trigger: "hover"`) drives `onHover`; `popup` drives `onClick`.
 */
function interaction(layer: MapLayer, opts: BuildOptions): Record<string, unknown> {
  const li = layerInteraction(layer);
  if (!li.popup && !li.tooltip && !li.highlight) return { pickable: false };
  return {
    pickable: true,
    ...(li.highlight ? { autoHighlight: true } : {}),
    ...(li.popup ? { onClick: (info: unknown) => opts.onClick?.(info, layer) } : {}),
    ...(li.tooltip ? { onHover: (info: unknown) => opts.onHover?.(info, layer) } : {})
  };
}

function extensionsFor(t: TranslatedStyleLayer, clipped = false): unknown[] {
  let per = extensionsCache.get(t);
  if (!per) {
    per = new Map();
    extensionsCache.set(t, per);
  }
  const key = clipped ? 'clipped' : 'plain';
  const cached = per.get(key);
  if (cached) return cached;
  const ext: unknown[] = [];
  if (t.needs.includes('path-style')) ext.push(pathStyle);
  if (t.needs.includes('collision')) ext.push(collision);
  if (clipped) ext.push(clip);
  per.set(key, ext);
  return ext;
}

/**
 * The tile's own lng/lat bounds, for `ClipExtension`.
 *
 * A tiler writes a feature into the buffer of every tile it touches, so each
 * tile must paint only its own area or the shared geometry is drawn once per
 * tile — visible as a darker band along every tile edge wherever the fill is
 * translucent. deck.gl's own `MVTLayer` clips its sublayers for exactly this
 * reason (visgl/deck.gl#10727); this mapper drives a bare `TileLayer` so that
 * one tile fetch can feed every style layer, which means doing that clip here.
 *
 * `clip_isInBounds` is half-open (`>= west && < east`), so a feature exactly on
 * a shared edge is drawn by one of the two tiles rather than both.
 */
export function tileClipBounds(tile: {
  boundingBox?: [number[], number[]] | number[][];
}): [number, number, number, number] | null {
  const bb = tile?.boundingBox;
  if (!bb || bb.length !== 2) return null;
  const [min, max] = bb as [number[], number[]];
  const [west, south] = min ?? [];
  const [east, north] = max ?? [];
  if (![west, south, east, north].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return null;
  }
  return [west!, south!, east!, north!];
}

function buildOne(p: PreparedLayer, opts: BuildOptions): Layer[] {
  const { layer, resolved, styleLayers } = p;
  const slot = slotProps(layer, opts);
  const picking = interaction(layer, opts);
  const attributeZoom = opts.attributeZoom ?? opts.zoom;
  const active = styleLayers.filter((t) => t.kind !== 'unsupported' && activeAtZoom(t, opts.zoom));

  switch (resolved.kind) {
    case 'unsupported':
      return [];

    /* ------------------------------------------------------- features */
    case 'features': {
      const layers: Layer[] = [];
      for (const t of active) {
        const data = cachedSelectFeatures(resolved.data.features, t, attributeZoom);
        if (data.length === 0) continue;
        layers.push(instantiate(t, data, { ...slot, ...picking }, opts.zoom, attributeZoom));
      }
      return layers.filter(Boolean);
    }

    /* -------------------------------------------------- vector tiles */
    case 'vector-tiles': {
      if (active.length === 0) return [];
      const available = resolved.availableLayers;
      return [
        new TileLayer<Feature[]>({
          id: `${layer.id}:tiles`,
          data: '',
          minZoom: resolved.minZoom,
          maxZoom: resolved.maxZoom,
          extent: resolved.extent,
          tileSize: 512,
          ...slot,
          ...picking,
          // Stable across rebuilds: a fresh closure here makes TileLayer treat
          // the fetch as changed and discard its tile cache on every zoom step.
          getTileData: stableClosure(
            p,
            'mvt',
            () =>
              (async ({
                index,
                signal
              }: {
                index: { x: number; y: number; z: number };
                signal?: AbortSignal | null;
              }) =>
                resolved.getTile(index.z, index.x, index.y, signal ?? undefined)) as never
          ) as never,
          renderSubLayers: (props) => {
            const features = (props.data ?? []) as Feature[];
            if (features.length === 0) return null;
            // The features arrive in WGS 84 (see `decodeMvt`), so the clip is
            // against the tile's own lng/lat bounds, not a tile-local square.
            const clipBounds = tileClipBounds(
              (props as { tile?: { boundingBox?: number[][] } }).tile ?? {}
            );
            return active
              .map((t) => {
                const bound = bindSourceLayer(t, available);
                if (bound === null) return null;
                const data = cachedSelectFeatures(
                  features,
                  t,
                  attributeZoom,
                  bound ? (f) => matchesSourceLayer(f, bound) : undefined
                );
                if (data.length === 0) return null;
                return instantiate(
                  t,
                  data,
                  { ...picking, id: `${props.id}:${t.styleLayerId}` },
                  opts.zoom,
                  attributeZoom,
                  clipBounds
                );
              })
              .filter((l): l is Layer => l !== null);
          }
        })
      ];
    }

    /* ------------------------------------------------- COG, on the GPU */
    case 'cog-gpu': {
      /*
       * `COGLayer` owns the tiling: it reads the file's own tiles at the
       * overview level the camera asks for and warps each one into Web
       * Mercator with a mesh, so there is no `TileLayer` here and no
       * WebMercatorQuad window read per tile.
       *
       * `renderTile` runs on every render and only rebuilds uniforms, so a
       * `rescale` change costs a draw, not a refetch. The caveat for this
       * spike is upstream of here: `applyMapDocument` rebuilds its layer
       * list from the document, so editing `rescale` in the document today
       * still re-resolves the source and reopens the COG. The shader chain
       * is ready for in-place updates; the document plumbing is not yet.
       */
      return [
        new COGLayer({
          id: `${layer.id}:cog`,
          source: resolved.cog as never,
          extent: resolved.extent,
          getTileData: resolved.getTileData as never,
          renderTile: resolved.renderTile as never,
          onTileUnload: resolved.onTileUnload as never,
          opacity: layer.opacity ?? 1,
          pickable: false,
          ...slot
        } as never)
      ];
    }

    /* --------------------------------------------- COG, CPU fallback */
    case 'cog-tiles': {
      return [
        new TileLayer({
          id: `${layer.id}:cog`,
          data: '',
          minZoom: resolved.minZoom,
          maxZoom: resolved.maxZoom,
          extent: resolved.extent,
          tileSize: resolved.tileSize,
          opacity: layer.opacity ?? 1,
          pickable: false,
          ...slot,
          getTileData: stableClosure(
            p,
            'cog',
            () =>
              (({ index }: { index: { x: number; y: number; z: number } }) =>
                resolved.getTileImage(
                  index.z,
                  index.x,
                  index.y,
                  tileBoundsWgs84(index.z, index.x, index.y)
                )) as never
          ),
          renderSubLayers: (props: {
            id: string;
            data: unknown;
            tile: { boundingBox: number[][] };
          }) => {
            if (!props.data) return null;
            const [[west, south], [east, north]] = props.tile.boundingBox as [
              [number, number],
              [number, number]
            ];
            return new BitmapLayer({
              id: props.id,
              image: props.data as never,
              bounds: [west, south, east, north],
              opacity: layer.opacity ?? 1
            });
          }
        } as never)
      ];
    }

    /* -------------------------------------------------- raster tiles */
    case 'raster-tiles': {
      return [
        new TileLayer({
          id: `${layer.id}:raster`,
          data: resolved.urlTemplate ?? '',
          minZoom: resolved.minZoom,
          maxZoom: resolved.maxZoom,
          extent: resolved.extent,
          tileSize: resolved.tileSize,
          opacity: layer.opacity ?? 1,
          pickable: false,
          ...slot,
          ...(resolved.getTileImage
            ? {
                getTileData: stableClosure(
                  p,
                  'raster',
                  () =>
                    (({ index }: { index: { x: number; y: number; z: number } }) =>
                      resolved.getTileImage!(index.z, index.x, index.y)) as never
                )
              }
            : {}),
          renderSubLayers: (props: {
            id: string;
            data: unknown;
            tile: { boundingBox: number[][] };
          }) => {
            if (!props.data) return null;
            const [[west, south], [east, north]] = props.tile.boundingBox as [
              [number, number],
              [number, number]
            ];
            return new BitmapLayer({
              id: props.id,
              image: props.data as never,
              bounds: [west, south, east, north],
              opacity: layer.opacity ?? 1
            });
          }
        } as never)
      ];
    }
  }
}

/**
 * Binding rule: "If the source has named layers (vector tiles), only style
 * layers whose `source-layer` exists in the data apply". Returns the
 * source-layer name to filter on, `undefined` for no filtering, or `null` to
 * drop the style layer entirely.
 *
 * "**A style layer naming no `source-layer` at all is kept**, even under a
 * `source_layers` restriction: the restriction says which of the data's layers
 * are in play, not that a style layer must name one" — hence the first line:
 * no `source-layer` means no filter, not a dropped layer. "An unbound layer is
 * the one that loses the map."
 */
export function bindSourceLayer(
  t: TranslatedStyleLayer,
  available: string[] | undefined
): string | undefined | null {
  if (!t.sourceLayer) return undefined;
  if (available && !available.includes(t.sourceLayer)) return null;
  return t.sourceLayer;
}

/**
 * How many of a stylesheet's layers a binding restriction left unbound.
 *
 * "Clients SHOULD report how many of the stylesheet's layers the restriction
 * left unbound, so a reader who sees less than they expected learns it was
 * `source_layers` and not the style."
 */
export function unboundStyleLayers(
  styleLayers: TranslatedStyleLayer[],
  available: string[] | undefined
): string[] {
  return styleLayers
    .filter((t) => bindSourceLayer(t, available) === null)
    .map((t) => t.sourceLayer!);
}

function matchesSourceLayer(f: Feature, sourceLayer: string): boolean {
  const name = (f.properties as Record<string, unknown> | null)?.layerName;
  // `layerProperty: 'layerName'` is set on the MVT loader; if a tile omits it
  // we keep the feature rather than silently drawing nothing.
  return name === undefined || name === sourceLayer;
}

function instantiate(
  t: TranslatedStyleLayer,
  data: Feature[],
  extra: Record<string, unknown>,
  zoom: number,
  attributeZoom: number = zoom,
  clipBounds?: [number, number, number, number] | null
): Layer {
  const triggers = attributeTriggers(t, attributeZoom);
  /*
   * `HeatmapLayer` aggregates into a texture rather than drawing the features,
   * so a per-fragment clip has nothing to act on; leave it unclipped. A tiled
   * heatmap double-counts points in tile buffers, which is a defect of the
   * aggregation, not of the clip.
   */
  const clipped = Boolean(clipBounds) && t.kind !== 'heatmap';
  const props = {
    id: t.id,
    data,
    ...materialize(t, zoom, attributeZoom),
    extensions: extensionsFor(t, clipped),
    ...(clipped ? { clipBounds } : {}),
    ...(triggers ? { updateTriggers: triggers } : {}),
    ...extra
  } as Record<string, unknown>;

  switch (t.kind) {
    case 'text':
      return new TextLayer({
        ...props,
        getPosition: (f: Feature) => firstPosition(f)
      } as never);
    case 'heatmap':
      return new HeatmapLayer({
        ...props,
        getPosition: (f: Feature) => firstPosition(f)
      } as never);
    default:
      return new GeoJsonLayer({
        // MapLibre creates its WebGL context with antialias:false, and an
        // interleaved deck.gl shares it, so line edges are hard unless asked.
        lineAntialiasing: true,
        pointAntialiasing: true,
        ...props
      } as never);
  }
}

/** TextLayer and HeatmapLayer want a position, not a geometry. */
export function firstPosition(f: Feature): [number, number] {
  const g = f.geometry as { type: string; coordinates: unknown } | null;
  if (!g) return [0, 0];
  let c: unknown = g.coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  const [x, y] = (c as number[]) ?? [0, 0];
  return [x ?? 0, y ?? 0];
}
