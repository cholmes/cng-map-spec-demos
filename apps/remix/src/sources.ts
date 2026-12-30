// Turning a spec Source Object into something MapLibre can hold.
//
// Every source type in the spec ends up as one of four things:
//   'vector'   a MapLibre vector source (named layers, a style binds to them)
//   'raster'   a MapLibre raster source (rendered imagery, no style)
//   'features' a MapLibre geojson source (one set of features)
//   'style'    a whole MapLibre style dropped in (the `maplibre-style` type)
//
// The three legacy protocols (`wms`, `wmts`, `ogc-tiles`) are translated into
// tile templates here, because that is the only form MapLibre takes.

import { PMTiles } from 'pmtiles';
import { localRef, providedLocalFile, type Layer, type Source } from '@cng-map-remix/map-doc';
import { loadFlatGeobuf, loadGeoJson, loadGeoParquet, type FeatureCollection } from './features.ts';

export type SourceShape = 'vector' | 'raster' | 'features' | 'style';

export interface ResolvedSource {
  shape: SourceShape;
  /** The MapLibre source definition, for 'vector' | 'raster' | 'features'. */
  def?: Record<string, unknown>;
  /**
   * Vector-layer names the data has, when they are knowable.
   * `undefined` on a 'features' source (the spec says `source-layer` is then
   * ignored); `null` when the source is tiled but its layer names cannot be
   * discovered without reading a tile.
   */
  sourceLayers?: string[] | null;
  /** For 'style': the fetched style document and its URL. */
  styleDoc?: Record<string, unknown>;
  styleUrl?: string;
  notes: string[];
  /** Feature count, for 'features'. */
  featureCount?: number;
  bbox?: [number, number, number, number];
}

const RASTER_TILE_SIZE = 256;

/** `pmtiles://` plus an absolute URL, which is what the protocol handler wants. */
const pmtilesUrl = (href: string): string => `pmtiles://${href}`;

async function localBlob(href: string): Promise<Blob> {
  const ref = localRef(href);
  if (!ref) throw new Error(`not a local reference: ${href}`);
  const blob = providedLocalFile(ref);
  if (!blob) throw new Error('the dropped file is no longer in this session — drop it again');
  return blob;
}

const isLocal = (href: string | undefined): boolean => typeof href === 'string' && localRef(href) !== null;

/** Vector-layer names from a PMTiles archive's own metadata. */
async function pmtilesVectorLayers(url: string): Promise<{ names: string[] | null; raster: boolean; bbox?: [number, number, number, number] }> {
  const archive = new PMTiles(url);
  const header = await archive.getHeader();
  const bbox: [number, number, number, number] | undefined =
    typeof header.minLon === 'number' ? [header.minLon, header.minLat, header.maxLon, header.maxLat] : undefined;
  if (header.tileType !== 1) return { names: null, raster: true, ...(bbox ? { bbox } : {}) };
  let names: string[] | null = null;
  try {
    const metadata = (await archive.getMetadata()) as { vector_layers?: { id?: unknown }[] } | undefined;
    const found = (metadata?.vector_layers ?? []).map((l) => l?.id).filter((id): id is string => typeof id === 'string');
    names = found.length ? found : null;
  } catch {
    names = null;
  }
  return { names, raster: false, ...(bbox ? { bbox } : {}) };
}

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return (await response.json()) as Record<string, unknown>;
}

/** A WMS GetMap template MapLibre can fill in. */
export function wmsTemplate(source: Source): string {
  const url = new URL(source.href as string);
  const params = url.searchParams;
  params.set('SERVICE', 'WMS');
  params.set('REQUEST', 'GetMap');
  params.set('VERSION', '1.3.0');
  params.set('LAYERS', ((source['layers'] as string[]) ?? []).join(','));
  params.set('STYLES', ((source['styles'] as string[]) ?? []).join(','));
  params.set('FORMAT', (source['format'] as string) ?? 'image/png');
  params.set('TRANSPARENT', String(source['transparent'] ?? true));
  params.set('CRS', 'EPSG:3857');
  params.set('WIDTH', String(RASTER_TILE_SIZE));
  params.set('HEIGHT', String(RASTER_TILE_SIZE));
  for (const [key, value] of Object.entries((source['dimensions'] as Record<string, unknown>) ?? {})) params.set(key.toUpperCase(), String(value));
  // The placeholder must survive URL encoding, so it is appended last.
  return `${url.toString()}&BBOX={bbox-epsg-3857}`;
}

/**
 * A WMTS KVP GetTile template.
 *
 * SPEC NOTE: this assumes the tile matrix ids are the zoom numbers of the
 * declared tile matrix set. Many services name them `EPSG:3857:7` or `07`, and
 * the document gives a client no way to know — resolving that needs the
 * capabilities XML, which the spec does not say to fetch.
 */
export function wmtsTemplate(source: Source): string {
  const url = new URL(source.href as string);
  const params = url.searchParams;
  params.set('SERVICE', 'WMTS');
  params.set('REQUEST', 'GetTile');
  params.set('VERSION', '1.0.0');
  params.set('LAYER', source['layer'] as string);
  params.set('STYLE', (source['style'] as string) ?? 'default');
  params.set('TILEMATRIXSET', (source['tile_matrix_set'] as string) ?? 'WebMercatorQuad');
  params.set('FORMAT', 'image/png');
  for (const [key, value] of Object.entries((source['dimensions'] as Record<string, unknown>) ?? {})) params.set(key.toUpperCase(), String(value));
  return `${url.toString()}&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}`;
}

/** An OGC API — Tiles `item` link template, rewritten to MapLibre's {z}/{x}/{y}. */
export function ogcTilesTemplate(tileset: Record<string, unknown>): string | null {
  const links = Array.isArray(tileset['links']) ? (tileset['links'] as Record<string, unknown>[]) : [];
  const item = links.find((l) => l['rel'] === 'item' && typeof l['href'] === 'string');
  const href = typeof item?.['href'] === 'string' ? item['href'] : undefined;
  if (!href) return null;
  return href
    .replace(/\{tileMatrix\}/gi, '{z}')
    .replace(/\{tileRow\}/gi, '{y}')
    .replace(/\{tileCol\}/gi, '{x}');
}

/** Resolve one layer's source into a MapLibre source definition. */
export async function resolveSource(layer: Layer, _sourceId: string): Promise<ResolvedSource> {
  const source = layer.source;
  const notes: string[] = [];
  const attribution = layer.attribution;
  const credit = attribution ? { attribution } : {};

  /**
   * For `highlight`: a client-built geojson source whose features carry no
   * `id` gets MapLibre's `generateId`, so hover `feature-state` still works —
   * but the ids are this session's, not the document's (the spec's Feature
   * identity section is about *stable* ids), so the layer says so and is
   * reported approximated rather than pretending the ids persist.
   */
  const idlessHighlight = (def: Record<string, unknown>, data: FeatureCollection): void => {
    if (layer.highlight !== true) return;
    const features = Array.isArray(data.features) ? data.features : [];
    const hasIds = features.length > 0 && features.every((f) => (f as { id?: unknown }).id !== undefined);
    if (hasIds) return;
    def['generateId'] = true;
    notes.push('Highlight is approximated: the data has no stable feature ids, so hover uses session-only generated ids.');
  };

  const features = async (load: Promise<{ data: FeatureCollection; note?: string }>): Promise<ResolvedSource> => {
    const result = await load;
    if (result.note) notes.push(result.note);
    const def: Record<string, unknown> = { type: 'geojson', data: result.data, ...credit };
    idlessHighlight(def, result.data);
    return {
      shape: 'features',
      def,
      notes,
      featureCount: result.data.features.length,
    };
  };

  const rasterDef = (tiles: string[], extra: Record<string, unknown> = {}): ResolvedSource => ({
    shape: 'raster',
    def: { type: 'raster', tiles, tileSize: RASTER_TILE_SIZE, ...extra, ...credit },
    notes,
  });

  switch (source.type) {
    case 'geojson': {
      if (source['data'] !== undefined) {
        const data = source['data'] as unknown as FeatureCollection;
        const def: Record<string, unknown> = { type: 'geojson', data, ...credit };
        idlessHighlight(def, data);
        return { shape: 'features', def, notes, featureCount: Array.isArray(data.features) ? data.features.length : 0 };
      }
      return features(isLocal(source.href) ? localBlob(source.href as string).then(loadGeoJson) : loadGeoJson(source.href as string));
    }
    case 'flatgeobuf':
      return features(isLocal(source.href) ? localBlob(source.href as string).then(loadFlatGeobuf) : loadFlatGeobuf(source.href as string));
    case 'geoparquet':
      return features(isLocal(source.href) ? localBlob(source.href as string).then(loadGeoParquet) : loadGeoParquet(source.href as string));

    case 'pmtiles': {
      const href = source.href as string;
      if (isLocal(href)) {
        // The pmtiles package can read a File through its own FileSource, but
        // the archive URL in a MapLibre source must be a string, so a dropped
        // archive is served from a blob URL for this session.
        const blob = await localBlob(href);
        const blobUrl = URL.createObjectURL(blob);
        const probe = await pmtilesVectorLayers(blobUrl);
        if (probe.raster) return rasterDef([`${pmtilesUrl(blobUrl)}/{z}/{x}/{y}`], probe.bbox ? { bounds: probe.bbox } : {});
        if (!probe.names) notes.push('The archive lists no vector layers; the style is bound to whatever it names.');
        return {
          shape: 'vector',
          def: { type: 'vector', url: pmtilesUrl(blobUrl), ...credit },
          sourceLayers: probe.names,
          notes,
          ...(probe.bbox ? { bbox: probe.bbox } : {}),
        };
      }
      const probe = await pmtilesVectorLayers(href);
      if (source['data_type'] === 'raster' || probe.raster) {
        if (source['data_type'] === 'vector' && probe.raster) notes.push('source.data_type says vector but the archive holds raster tiles; drawn as raster.');
        return rasterDef([`${pmtilesUrl(href)}/{z}/{x}/{y}`], probe.bbox ? { bounds: probe.bbox } : {});
      }
      if (!probe.names) notes.push('The archive lists no vector layers; the style is bound to whatever it names.');
      return {
        shape: 'vector',
        def: { type: 'vector', url: pmtilesUrl(href), ...credit },
        sourceLayers: probe.names,
        notes,
        ...(probe.bbox ? { bbox: probe.bbox } : {}),
      };
    }

    case 'tilejson': {
      const doc = await fetchJson(source.href as string);
      const vectorLayers = Array.isArray(doc['vector_layers']) ? (doc['vector_layers'] as { id?: unknown }[]) : [];
      const names = vectorLayers.map((l) => l?.id).filter((id): id is string => typeof id === 'string');
      const bbox = Array.isArray(doc['bounds']) && doc['bounds'].length >= 4 ? (doc['bounds'].slice(0, 4) as [number, number, number, number]) : undefined;
      const isVector = source['data_type'] === 'vector' || names.length > 0;
      if (!isVector) {
        const tiles = Array.isArray(doc['tiles']) ? (doc['tiles'] as string[]) : [];
        if (!tiles.length) throw new Error('the TileJSON names no tiles');
        return rasterDef(tiles, {
          ...(typeof doc['minzoom'] === 'number' ? { minzoom: doc['minzoom'] } : {}),
          ...(typeof doc['maxzoom'] === 'number' ? { maxzoom: doc['maxzoom'] } : {}),
          ...(typeof doc['attribution'] === 'string' && doc['attribution'] ? { attribution: doc['attribution'] } : {}),
        });
      }
      return {
        shape: 'vector',
        // MapLibre reads a TileJSON URL itself; one fetch here, one there, but
        // the layer names must be known before the style can be bound.
        def: { type: 'vector', url: source.href, ...credit },
        sourceLayers: names.length ? names : null,
        notes,
        ...(bbox ? { bbox } : {}),
      };
    }

    case 'ogc-tiles': {
      const tileset = await fetchJson(source.href as string);
      const template = ogcTilesTemplate(tileset);
      if (!template) throw new Error('the tileset resource has no templated `item` link to build tile URLs from');
      const declared = typeof tileset['tileMatrixSetURI'] === 'string' ? (tileset['tileMatrixSetURI'] as string) : undefined;
      const wanted = (source['tile_matrix_set'] as string) ?? 'WebMercatorQuad';
      if (declared && !declared.includes(wanted)) {
        notes.push(`The tileset declares tile matrix set ${declared}, not ${wanted}; tiles may not line up with Web Mercator.`);
      }
      if (source['data_type'] === 'vector') {
        const layers = Array.isArray(tileset['layers'])
          ? (tileset['layers'] as { id?: unknown }[]).map((l) => l?.id).filter((id): id is string => typeof id === 'string')
          : [];
        return { shape: 'vector', def: { type: 'vector', tiles: [template], ...credit }, sourceLayers: layers.length ? layers : null, notes };
      }
      return rasterDef([template]);
    }

    case 'xyz': {
      const href = source.href as string;
      const servers = Array.isArray(source['servers']) ? (source['servers'] as string[]) : undefined;
      const tiles = servers?.length ? servers.map((s) => href.replace(/\{s\}/g, s)) : [href];
      const zooms = {
        ...(typeof source['min_tile_zoom'] === 'number' ? { minzoom: source['min_tile_zoom'] } : {}),
        // A MapLibre source maxzoom is the last zoom tiles exist for, and it
        // overzooms above — the same meaning as max_tile_zoom.
        ...(typeof source['max_tile_zoom'] === 'number' ? { maxzoom: source['max_tile_zoom'] } : {}),
        ...(Array.isArray(source['bounds']) ? { bounds: source['bounds'] } : {}),
        ...(source['scheme'] === 'tms' ? { scheme: 'tms' } : {}),
      };
      if (source['format'] === 'mvt') {
        return { shape: 'vector', def: { type: 'vector', tiles, ...zooms, ...credit }, sourceLayers: null, notes };
      }
      return rasterDef(tiles, zooms);
    }

    case 'wms':
      return rasterDef([wmsTemplate(source)]);
    case 'wmts':
      return rasterDef([wmtsTemplate(source)]);

    case 'cog':
      // Drawn by @cngeo/maplibre's deck.gl COG renderer, not by a MapLibre source.
      throw new Error('a cog source is drawn by the deck.gl renderer, not resolved here');

    case 'maplibre-style': {
      const styleUrl = source.href as string;
      const styleDoc = await fetchJson(styleUrl);
      return { shape: 'style', styleDoc, styleUrl, notes };
    }

    default:
      throw new Error(`this client does not support source type ${String((source as { type: string }).type)}`);
  }
}

/** A MapLibre source id for a layer, stable across re-adds. */
export function sourceIdFor(layerId: string): string {
  return `cngmap:${layerId}`;
}

export { RASTER_TILE_SIZE };
