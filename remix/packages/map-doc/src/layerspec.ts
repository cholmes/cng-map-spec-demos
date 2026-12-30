// Conversion between a Cloud-Native Map Layer Object and @cngeo/spec's
// LayerSpec (`cng-layer/1.0`).
//
// The two models overlap but do not nest: a LayerSpec says "one thing a map
// can show" with a closed `kind`, a Layer Object says "one source plus its
// portrayal" with a closed `source.type`. Where they overlap, conversion is
// lossless in the fields both carry; where they do not, the conversion returns
// a reason instead of a guess. Those reasons are evidence for the feedback
// list, so they are spelled out rather than swallowed.
//
// The LayerSpec shape is declared structurally here so this package has no
// runtime dependency and its tests run in plain Node.

import type { Layer, Source } from './types.ts';

export type LayerKind = 'pmtiles-vector' | 'raster-tiles' | 'cog' | 'scenes' | 'geojson' | 'timeline' | 'table' | 'unsupported';

export interface LayerAttribution {
  text?: string;
  license?: string;
  url?: string;
  shareAlike?: boolean;
  share_alike?: boolean;
}

export interface LayerSpec {
  spec: 'cng-layer/1.0';
  id: string;
  title: string;
  kind: LayerKind;
  source: Record<string, unknown>;
  style?: Record<string, unknown>;
  bbox?: [number, number, number, number];
  temporal?: [string | null, string | null];
  attribution: LayerAttribution[];
  group?: string;
  thumbnail?: string;
}

export const LAYER_SPEC = 'cng-layer/1.0';

export type Conversion<T> = { ok: true; value: T; notes: string[] } | { ok: false; reason: string };

const flat = (bbox: number[] | undefined): [number, number, number, number] | undefined => {
  if (!bbox) return undefined;
  const box = bbox.length === 6 ? [bbox[0], bbox[1], bbox[3], bbox[4]] : bbox;
  if (box.length !== 4 || box.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return undefined;
  const [w, s, e, n] = box as [number, number, number, number];
  return w <= e && s <= n ? [w, s, e, n] : undefined;
};

const isVector = (source: Source): boolean => {
  if (source.type === 'xyz') return source['format'] === 'mvt';
  return source['data_type'] === 'vector';
};

/** Is this source rendered imagery served as plain XYZ raster tiles? */
function rasterTileTemplates(source: Source): string[] | undefined {
  if (source.type === 'xyz' && source['format'] !== 'mvt' && typeof source.href === 'string') return [source.href];
  return undefined;
}

/**
 * A Layer Object as a LayerSpec, for handing to @cngeo/maplibre's LayerManager.
 */
export function toLayerSpec(layer: Layer): Conversion<LayerSpec> {
  const notes: string[] = [];
  const source = layer.source;
  const bbox = flat(layer.bbox);
  const common = {
    spec: LAYER_SPEC as 'cng-layer/1.0',
    id: layer.id,
    title: layer.title ?? layer.id,
    attribution: layer.attribution ? [{ text: layer.attribution }] : [],
    ...(bbox ? { bbox } : {}),
    ...(layer.group ? { group: layer.group } : {}),
  };

  switch (source.type) {
    case 'pmtiles': {
      if (source['data_type'] === 'raster') {
        return { ok: false, reason: 'LayerSpec has no kind for a raster PMTiles archive (pmtiles-vector is vector-only)' };
      }
      if (source['data_type'] === undefined) notes.push('source.data_type was absent; assumed vector, which is what pmtiles-vector means');
      const styleHref = layer.style?.href;
      if (layer.style?.layers?.length && styleHref) {
        notes.push('the inline style patch cannot be carried in a LayerSpec: source.style.url is a plain URL, so the patch is applied by this client instead');
      }
      return {
        ok: true,
        notes,
        value: {
          ...common,
          kind: 'pmtiles-vector',
          source: {
            url: source.href as string,
            layers: Array.isArray(source['source_layers']) ? (source['source_layers'] as string[]) : [],
            ...(styleHref ? { style: { url: styleHref } } : {}),
          },
        },
      };
    }
    case 'cog': {
      const { type: _type, href, ...render } = source as Record<string, unknown> & { href: string };
      if (Object.keys(render).length) notes.push(`render parameters (${Object.keys(render).join(', ')}) have no LayerSpec field and are dropped`);
      return { ok: true, notes, value: { ...common, kind: 'cog', source: { url: href } } };
    }
    case 'geojson': {
      const data = source['data'];
      if (data === undefined && typeof source.href !== 'string') return { ok: false, reason: 'a geojson source with neither href nor data' };
      return {
        ok: true,
        notes,
        value: { ...common, kind: 'geojson', source: data !== undefined ? { data } : { url: source.href as string } },
      };
    }
    case 'xyz':
    case 'tilejson':
    case 'ogc-tiles': {
      if (isVector(source)) {
        return { ok: false, reason: `LayerSpec has no kind for vector tiles delivered as ${source.type} (pmtiles-vector requires a PMTiles archive)` };
      }
      const tiles = rasterTileTemplates(source);
      if (!tiles) {
        return {
          ok: false,
          reason: `a ${source.type} source must be resolved to tile templates before it is a raster-tiles LayerSpec (fetch the TileJSON / tileset document first)`,
        };
      }
      return {
        ok: true,
        notes,
        value: {
          ...common,
          kind: 'raster-tiles',
          source: {
            tiles,
            ...(typeof source['min_tile_zoom'] === 'number' ? { minzoom: source['min_tile_zoom'] } : {}),
            ...(typeof source['max_tile_zoom'] === 'number' ? { maxzoom: source['max_tile_zoom'] } : {}),
            ...(Array.isArray(source['bounds']) ? { bounds: source['bounds'] } : {}),
            ...(source['scheme'] === 'tms' ? { scheme: 'tms' } : {}),
          },
        },
      };
    }
    case 'wms':
      return { ok: false, reason: 'LayerSpec has no WMS kind; a WMS GetMap template is not an XYZ template' };
    case 'wmts':
      return { ok: false, reason: 'LayerSpec has no WMTS kind; resolve the capabilities to a tile template first' };
    case 'geoparquet':
      return { ok: false, reason: 'LayerSpec has no geoparquet kind (layersFromCollection reports untiled GeoParquet as `unsupported`)' };
    case 'flatgeobuf':
      return { ok: false, reason: 'LayerSpec has no flatgeobuf kind' };
    case 'maplibre-style':
      return { ok: false, reason: 'LayerSpec has no kind for a whole MapLibre style' };
    default:
      return { ok: false, reason: `unknown source type ${String((source as { type: string }).type)}` };
  }
}

export interface FromLayerSpecOptions {
  /** The STAC record the spec came from, recorded as `provenance`. */
  provenance?: { href: string; type?: string; asset?: string };
  /** Overrides, e.g. a slot or group the panel chose. */
  overrides?: Partial<Layer>;
}

/** A LayerSpec as a Layer Object. */
export function fromLayerSpec(spec: LayerSpec, options: FromLayerSpecOptions = {}): Conversion<Layer> {
  const notes: string[] = [];
  const source = spec.source;
  const attribution = spec.attribution
    ?.map((a) => [a.text, a.license].filter(Boolean).join(' · '))
    .filter((t) => t !== '')
    .join('; ');
  const common: Omit<Layer, 'source'> = {
    id: spec.id,
    title: spec.title,
    ...(attribution ? { attribution } : {}),
    ...(spec.bbox ? { bbox: [...spec.bbox] } : {}),
    ...(spec.group ? { group: spec.group } : {}),
    ...(options.provenance ? { provenance: { ...options.provenance } } : {}),
  };
  if (spec.temporal) notes.push('LayerSpec.temporal has no Layer Object field in map_version 0.1.0 and is dropped');
  if (spec.thumbnail) notes.push('LayerSpec.thumbnail has no per-layer field in map_version 0.1.0 and is dropped');

  const build = (layerSource: Source, extra: Partial<Layer> = {}): Conversion<Layer> => ({
    ok: true,
    notes,
    value: { ...common, ...extra, source: layerSource, ...options.overrides } as Layer,
  });

  switch (spec.kind) {
    case 'pmtiles-vector': {
      const layers = Array.isArray(source['layers']) ? (source['layers'] as string[]) : [];
      const styleUrl = (source['style'] as { url?: string } | undefined)?.url;
      return build(
        {
          type: 'pmtiles',
          href: String(source['url']),
          data_type: 'vector',
          ...(layers.length ? { source_layers: layers } : {}),
        },
        styleUrl ? { style: { href: styleUrl } } : {},
      );
    }
    case 'raster-tiles': {
      const tiles = Array.isArray(source['tiles']) ? (source['tiles'] as string[]) : [];
      if (!tiles.length) return { ok: false, reason: 'a raster-tiles spec with no tile templates' };
      if (tiles.length > 1) notes.push(`only the first of ${tiles.length} tile templates is kept: an xyz source has one href (see source.servers for the {s} case)`);
      if (source['tileSize'] !== undefined && source['tileSize'] !== 256) {
        notes.push(`tileSize ${String(source['tileSize'])} has no xyz source field; the client assumes 256`);
      }
      return build({
        type: 'xyz',
        href: tiles[0] as string,
        format: 'png',
        ...(typeof source['minzoom'] === 'number' ? { min_tile_zoom: source['minzoom'] } : {}),
        ...(typeof source['maxzoom'] === 'number' ? { max_tile_zoom: source['maxzoom'] } : {}),
        ...(Array.isArray(source['bounds']) ? { bounds: source['bounds'] as number[] } : {}),
        ...(source['scheme'] === 'tms' ? { scheme: 'tms' as const } : {}),
      });
    }
    case 'cog':
      return build({ type: 'cog', href: String(source['url']) });
    case 'geojson':
      return source['data'] !== undefined
        ? build({ type: 'geojson', data: source['data'] as Record<string, unknown> })
        : build({ type: 'geojson', href: String(source['url']) });
    case 'scenes':
      return { ok: false, reason: 'a scenes layer is an imagery search, not one source: no Layer Object equivalent' };
    case 'timeline':
      return { ok: false, reason: 'non-spatial dimensions are deferred in map_version 0.1.0 (Known gaps: "dated layers in an exclusive group" is the interim pattern)' };
    case 'table':
      return { ok: false, reason: 'a table has no geometry: nothing to draw' };
    case 'unsupported':
      return { ok: false, reason: String(source['reason'] ?? 'unsupported') };
    default:
      return { ok: false, reason: `unknown LayerSpec kind ${String(spec.kind)}` };
  }
}

/**
 * Timeline chunks as the spec's interim pattern: dated layers in an exclusive
 * group. The spec names this in Known gaps but defines no mechanics, so this
 * is a client reading of it.
 */
export function timelineAsExclusiveGroup(spec: LayerSpec, groupId = `${spec.id}-time`): { layers: Layer[]; group: { id: string; title: string; visibility_mode: 'exclusive' } } | undefined {
  const chunks = spec.source['chunks'];
  if (spec.kind !== 'timeline' || !Array.isArray(chunks)) return undefined;
  const layers: Layer[] = [];
  for (const raw of chunks) {
    const chunk = raw as { id?: unknown; url?: unknown; start?: unknown };
    if (typeof chunk.id !== 'string' || typeof chunk.url !== 'string') continue;
    layers.push({
      id: `${spec.id}:${chunk.id}`,
      title: typeof chunk.start === 'string' ? `${spec.title} — ${chunk.start.slice(0, 10)}` : `${spec.title} — ${chunk.id}`,
      group: groupId,
      visible: layers.length === 0,
      source: { type: 'pmtiles', href: chunk.url, data_type: 'vector' },
      ...(spec.bbox ? { bbox: [...spec.bbox] } : {}),
    });
  }
  if (!layers.length) return undefined;
  return { layers, group: { id: groupId, title: `${spec.title} over time`, visibility_mode: 'exclusive' } };
}
