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
import { HeatmapLayer } from '@deck.gl/aggregation-layers';
import { PathStyleExtension, CollisionFilterExtension } from '@deck.gl/extensions';
import type { Feature } from 'geojson';

import type { MapLayer } from './types.js';
import { activeAtZoom, materialize, type TranslatedStyleLayer } from './style/translate.js';
import { selectFeatures, tileBoundsWgs84, type ResolvedSource } from './sources/index.js';

export interface PreparedLayer {
  layer: MapLayer;
  resolved: ResolvedSource;
  styleLayers: TranslatedStyleLayer[];
  /** Resolved visibility, after exclusive-group enforcement and user toggles. */
  visible: boolean;
}

export interface BuildOptions {
  zoom: number;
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

function interaction(layer: MapLayer, opts: BuildOptions): Record<string, unknown> {
  if (!layer.popup) return { pickable: false };
  return {
    pickable: true,
    autoHighlight: true,
    onClick: (info: unknown) => opts.onClick?.(info, layer),
    ...(layer.popup.trigger === 'hover'
      ? { onHover: (info: unknown) => opts.onHover?.(info, layer) }
      : {})
  };
}

function extensionsFor(t: TranslatedStyleLayer): unknown[] {
  const ext: unknown[] = [];
  if (t.needs.includes('path-style')) ext.push(pathStyle);
  if (t.needs.includes('collision')) ext.push(collision);
  return ext;
}

function buildOne(p: PreparedLayer, opts: BuildOptions): Layer[] {
  const { layer, resolved, styleLayers } = p;
  const slot = slotProps(layer, opts);
  const picking = interaction(layer, opts);
  const active = styleLayers.filter((t) => t.kind !== 'unsupported' && activeAtZoom(t, opts.zoom));

  switch (resolved.kind) {
    case 'unsupported':
      return [];

    /* ------------------------------------------------------- features */
    case 'features': {
      const layers: Layer[] = [];
      for (const t of active) {
        const data = selectFeatures(resolved.data.features, t.geometryTypes, t.filter, opts.zoom);
        if (data.length === 0) continue;
        layers.push(instantiate(t, data, { ...slot, ...picking }, opts.zoom));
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
          getTileData: async ({ index, signal }) =>
            resolved.getTile(index.z, index.x, index.y, signal ?? undefined),
          renderSubLayers: (props) => {
            const features = (props.data ?? []) as Feature[];
            if (features.length === 0) return null;
            return active
              .map((t) => {
                const bound = bindSourceLayer(t, available);
                if (bound === null) return null;
                const data = selectFeatures(
                  bound ? features.filter((f) => matchesSourceLayer(f, bound)) : features,
                  t.geometryTypes,
                  t.filter,
                  opts.zoom
                );
                if (data.length === 0) return null;
                return instantiate(t, data, { ...picking, id: `${props.id}:${t.styleLayerId}` }, opts.zoom);
              })
              .filter((l): l is Layer => l !== null);
          }
        })
      ];
    }

    /* ----------------------------------------------------------- COG */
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
          getTileData: ({ index }: { index: { x: number; y: number; z: number } }) =>
            resolved.getTileImage(
              index.z,
              index.x,
              index.y,
              tileBoundsWgs84(index.z, index.x, index.y)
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
                getTileData: ({ index }: { index: { x: number; y: number; z: number } }) =>
                  resolved.getTileImage!(index.z, index.x, index.y)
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
 */
export function bindSourceLayer(
  t: TranslatedStyleLayer,
  available: string[] | undefined
): string | undefined | null {
  if (!t.sourceLayer) return undefined;
  if (available && !available.includes(t.sourceLayer)) return null;
  return t.sourceLayer;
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
  zoom: number
): Layer {
  const props = {
    id: t.id,
    data,
    ...materialize(t, zoom),
    extensions: extensionsFor(t),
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
