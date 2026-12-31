/**
 * Tiled sources: `pmtiles`, `xyz`, `tilejson`, `ogc-tiles`, `wms`, `wmts`.
 *
 * Every tiled vector source is normalised to one shape — a `getTile(z, x, y)`
 * returning GeoJSON features in WGS 84 — and fed to a deck.gl `TileLayer`
 * whose `renderSubLayers` fans out to one sublayer per style layer. Using
 * TileLayer rather than MVTLayer is deliberate: MVTLayer owns `getTileData`
 * and `renderSubLayers`, which is exactly the pair we need to control in
 * order to apply the spec's binding rules per style layer from a single
 * tile fetch.
 */

import type { Feature } from 'geojson';
import type { Diagnostic, Source } from '../types.js';

export interface VectorTileSource {
  kind: 'vector-tiles';
  getTile: (z: number, x: number, y: number, signal?: AbortSignal) => Promise<Feature[]>;
  minZoom: number;
  maxZoom: number;
  /** `[west, south, east, north]`, for TileLayer's `extent`. */
  extent?: [number, number, number, number];
  /** Source-layer names present in the archive, when we can learn them. */
  availableLayers?: string[];
  attribution?: string;
}

export interface RasterTileSource {
  kind: 'raster-tiles';
  /** A `{z}/{x}/{y}` template, when the tiles are plain HTTP. */
  urlTemplate?: string;
  /** Used instead of a template when bytes must be pulled from an archive. */
  getTileImage?: (z: number, x: number, y: number) => Promise<ImageBitmap | null>;
  minZoom: number;
  maxZoom: number;
  extent?: [number, number, number, number];
  tileSize: number;
  attribution?: string;
}

export interface UnsupportedSource {
  kind: 'unsupported';
  reason: string;
  /**
   * Which of the spec's two "not drawn" statuses this is: `skipped` for a fact
   * about this client (a type it cannot read, a matrix set it cannot index),
   * `failed` for a fact about the server (404, CORS, a corrupt archive).
   * Defaults to `skipped`.
   */
  status?: 'skipped' | 'failed';
}

export type TiledSource = VectorTileSource | RasterTileSource | UnsupportedSource;

const RASTER_FORMATS = new Set(['png', 'jpeg', 'jpg', 'webp', 'avif']);

/* ------------------------------------------------------------------ *
 * MVT decoding
 * ------------------------------------------------------------------ */

async function decodeMvt(
  bytes: ArrayBuffer,
  z: number,
  x: number,
  y: number,
  layers?: string[]
): Promise<Feature[]> {
  // loaders.gl 5 moved the MVT loader under @loaders.gl/tiles and dropped the
  // `geojson` shape in favour of `geojson-table`, which wraps the features.
  const { MVTLoader } = await import('@loaders.gl/tiles/mvt/bundled');
  const result = (await MVTLoader.parse(bytes, {
    mvt: {
      shape: 'geojson-table',
      coordinates: 'wgs84',
      tileIndex: { x, y, z },
      layerProperty: 'layerName',
      ...(layers && layers.length > 0 ? { layers } : {})
    }
  })) as { features?: Feature[] } | Feature[];
  if (Array.isArray(result)) return result;
  return result.features ?? [];
}

/* ------------------------------------------------------------------ *
 * PMTiles
 * ------------------------------------------------------------------ */

export async function openPmtiles(
  source: Source & { href: string; data_type?: string; source_layers?: string[] },
  scope: string,
  diagnostics: Diagnostic[]
): Promise<TiledSource> {
  const { PMTiles, TileType } = await import('pmtiles');
  const archive = new PMTiles(source.href);
  const header = await archive.getHeader();

  const declared = source.data_type;
  const actual =
    header.tileType === TileType.Mvt
      ? 'vector'
      : header.tileType === TileType.Unknown
        ? undefined
        : 'raster';
  if (declared && actual && declared !== actual) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'data_type',
      message:
        `source declares data_type "${declared}" but the PMTiles header says ` +
        `"${actual}"; the header wins. This is exactly the fetch that data_type exists to avoid, ` +
        'and the spec calls it RECOMMENDED rather than required, so a client must make it anyway.'
    });
  }

  const extent: [number, number, number, number] = [
    header.minLon,
    header.minLat,
    header.maxLon,
    header.maxLat
  ];

  if ((actual ?? declared) === 'vector') {
    let availableLayers: string[] | undefined;
    try {
      const meta = (await archive.getMetadata()) as {
        vector_layers?: Array<{ id: string }>;
      };
      availableLayers = meta?.vector_layers?.map((l) => l.id);
    } catch {
      /* metadata is optional */
    }
    const restrict = source.source_layers;
    if (restrict && availableLayers) {
      const missing = restrict.filter((l) => !availableLayers!.includes(l));
      if (missing.length > 0) {
        diagnostics.push({
          scope,
          kind: 'loaded',
          construct: 'source_layers',
          message: `source_layers names layers absent from the archive: ${missing.join(', ')}`
        });
      }
    }
    return {
      kind: 'vector-tiles',
      minZoom: header.minZoom,
      maxZoom: header.maxZoom,
      extent,
      availableLayers,
      getTile: async (z, x, y, signal) => {
        const tile = await archive.getZxy(z, x, y, signal);
        if (!tile) return [];
        return decodeMvt(tile.data, z, x, y, restrict);
      }
    };
  }

  return {
    kind: 'raster-tiles',
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    extent,
    tileSize: 256,
    getTileImage: async (z, x, y) => {
      const tile = await archive.getZxy(z, x, y);
      if (!tile) return null;
      const mime =
        header.tileType === TileType.Png
          ? 'image/png'
          : header.tileType === TileType.Jpeg
            ? 'image/jpeg'
            : header.tileType === TileType.Webp
              ? 'image/webp'
              : 'image/avif';
      return createImageBitmap(new Blob([tile.data], { type: mime }));
    }
  };
}

/* ------------------------------------------------------------------ *
 * XYZ
 * ------------------------------------------------------------------ */

export function openXyz(
  source: Source & {
    href: string;
    format?: string;
    min_tile_zoom?: number;
    max_tile_zoom?: number;
    bounds?: number[];
    scheme?: string;
    servers?: string[];
  },
  scope: string,
  diagnostics: Diagnostic[]
): TiledSource {
  let template = source.href;
  if (template.includes('{s}')) {
    const servers = source.servers ?? [];
    if (servers.length === 0) {
      diagnostics.push({
        scope,
        kind: 'loaded',
        construct: '{s}',
        message: 'the template has an `{s}` placeholder but the source lists no `servers`; removed'
      });
      template = template.replace('{s}', '');
    } else {
      // deck.gl's URLTemplate accepts an array and round-robins over it.
      return finishXyz(
        servers.map((s) => template.replace('{s}', s)),
        source,
        scope,
        diagnostics
      );
    }
  }
  return finishXyz([template], source, scope, diagnostics);
}

function finishXyz(
  templates: string[],
  source: {
    format?: string;
    min_tile_zoom?: number;
    max_tile_zoom?: number;
    bounds?: number[];
    scheme?: string;
  },
  scope: string,
  diagnostics: Diagnostic[]
): TiledSource {
  const minZoom = source.min_tile_zoom ?? 0;
  // `max_tile_zoom` is inclusive and clients overzoom above it, which is what
  // TileLayer's `maxZoom` means.
  const maxZoom = source.max_tile_zoom ?? 22;
  const extent = source.bounds && source.bounds.length >= 4
    ? (source.bounds.slice(0, 4) as [number, number, number, number])
    : undefined;

  if (source.scheme === 'tms') {
    diagnostics.push({
      scope,
      kind: 'approximated',
      construct: 'scheme: tms',
      message:
        'deck.gl TileLayer indexes tiles top-left-origin only; the row is flipped in ' +
        'getTileData, which works for a URL template but not for sources that need the ' +
        'original index downstream'
    });
  }

  const format = (source.format ?? 'png').toLowerCase();
  if (format === 'mvt') {
    return {
      kind: 'vector-tiles',
      minZoom,
      maxZoom,
      extent,
      getTile: async (z, x, y, signal) => {
        const url = fillTemplate(templates, z, x, flipIfTms(source.scheme, y, z));
        const res = await fetch(url, { signal });
        if (!res.ok) return [];
        return decodeMvt(await res.arrayBuffer(), z, x, y);
      }
    };
  }
  if (!RASTER_FORMATS.has(format)) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: `format: ${format}`,
      message: 'unrecognised `format`; treated as a raster tile template'
    });
  }
  return {
    kind: 'raster-tiles',
    urlTemplate: templates.length === 1 ? templates[0] : undefined,
    getTileImage:
      templates.length === 1 && source.scheme !== 'tms'
        ? undefined
        : async (z, x, y) => {
            const url = fillTemplate(templates, z, x, flipIfTms(source.scheme, y, z));
            const res = await fetch(url);
            if (!res.ok) return null;
            return createImageBitmap(await res.blob());
          },
    minZoom,
    maxZoom,
    extent,
    tileSize: 256
  };
}

function flipIfTms(scheme: string | undefined, y: number, z: number): number {
  return scheme === 'tms' ? Math.pow(2, z) - 1 - y : y;
}

function fillTemplate(templates: string[], z: number, x: number, y: number): string {
  const t = templates[(x + y) % templates.length]!;
  return t
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));
}

/* ------------------------------------------------------------------ *
 * TileJSON
 * ------------------------------------------------------------------ */

export async function openTileJson(
  source: Source & { href: string; data_type?: string },
  scope: string,
  diagnostics: Diagnostic[],
  fetcher: (u: string) => Promise<Response> = fetch
): Promise<TiledSource> {
  const res = await fetcher(source.href);
  if (!res.ok) {
    return {
      kind: 'unsupported',
      reason: `TileJSON fetch failed: ${res.status} ${res.statusText}`,
      status: 'failed'
    };
  }
  const tj = (await res.json()) as {
    tiles?: string[];
    minzoom?: number;
    maxzoom?: number;
    bounds?: number[];
    attribution?: string;
    vector_layers?: Array<{ id: string }>;
    format?: string;
  };
  const tiles = tj.tiles ?? [];
  if (tiles.length === 0) {
    return { kind: 'unsupported', reason: 'TileJSON document lists no `tiles`' };
  }
  const isVector =
    source.data_type === 'vector' ||
    (!!tj.vector_layers && tj.vector_layers.length > 0) ||
    tj.format === 'pbf' ||
    tiles[0]!.includes('.pbf') ||
    tiles[0]!.includes('.mvt');

  const inner = finishXyz(
    tiles,
    {
      format: isVector ? 'mvt' : (tj.format ?? 'png'),
      min_tile_zoom: tj.minzoom,
      max_tile_zoom: tj.maxzoom,
      bounds: tj.bounds
    },
    scope,
    diagnostics
  );
  if (inner.kind !== 'unsupported') inner.attribution = tj.attribution;
  if (inner.kind === 'vector-tiles' && tj.vector_layers) {
    inner.availableLayers = tj.vector_layers.map((l) => l.id);
  }
  return inner;
}

/* ------------------------------------------------------------------ *
 * OGC API — Tiles
 * ------------------------------------------------------------------ */

/**
 * Does this href carry row/column/zoom placeholders — the OGC spelling or the
 * XYZ one? Case-insensitive: OGC API — Tiles writes `{tileMatrix}` and the
 * WMTS RESTful convention `{TileMatrix}`, and services ship both.
 */
export function isTileTemplate(href: string | undefined): boolean {
  if (!href) return false;
  return (
    /\{(tileMatrix|z)\}/i.test(href) &&
    /\{(tileRow|y)\}/i.test(href) &&
    /\{(tileCol|x)\}/i.test(href)
  );
}

export async function openOgcTiles(
  source: Source & { href: string; data_type?: string; tile_matrix_set?: string },
  scope: string,
  diagnostics: Diagnostic[],
  fetcher: (u: string) => Promise<Response> = fetch
): Promise<TiledSource> {
  const tms = source.tile_matrix_set ?? 'WebMercatorQuad';
  if (tms !== 'WebMercatorQuad') {
    /*
     * "Rewriting `{tileMatrix}/{tileRow}/{tileCol}` to `{z}/{y}/{x}` and
     * handing the result to an XYZ reader is valid **only for
     * WebMercatorQuad-like matrix sets** … For any other `tile_matrix_set`, a
     * client without a real tile-matrix-set implementation MAY report the
     * layer skipped naming the matrix set, which is the conforming answer
     * rather than drawing tiles in the wrong places."
     */
    return {
      kind: 'unsupported',
      reason:
        `tile_matrix_set "${tms}" is not WebMercatorQuad. deck.gl's TileLayer indexes tiles ` +
        'in the Web Mercator quadtree only, so another matrix set would need a custom ' +
        'Tileset2D; rewriting its template to {z}/{y}/{x} would draw tiles in the wrong places.'
    };
  }
  const res = await fetcher(source.href);
  if (!res.ok) {
    return {
      kind: 'unsupported',
      reason: `tileset fetch failed: ${res.status} ${res.statusText}`,
      status: 'failed'
    };
  }
  const doc = (await res.json()) as {
    links?: Array<{ rel?: string; href?: string; type?: string; templated?: boolean }>;
    tileMatrixSetLimits?: Array<{ tileMatrix?: string }>;
    dataType?: string;
  };
  /*
   * "`href` is the tileset resource, and the template lives in its links:
   * clients MUST read the **templated `item` link** — the first `item` link
   * whose `href` carries `{tileMatrix}`/`{tileRow}`/`{tileCol}` (or the XYZ
   * spelling) — and MUST NOT guess a path from `href`." So the relation picks
   * the candidates and the placeholders pick among them: a tileset that lists
   * an untemplated `item` (a single tile, a metadata document) is passed over
   * rather than turned into a template by string surgery.
   */
  const itemLink = doc.links?.find(
    (l) => (l.rel === 'item' || l.rel?.endsWith('/item')) && isTileTemplate(l.href)
  );
  if (!itemLink?.href) {
    return {
      kind: 'unsupported',
      reason:
        'the tileset document has no templated `item` link — no `item` link whose href carries ' +
        '{tileMatrix}/{tileRow}/{tileCol} or the {z}/{y}/{x} spelling. The spec says a client ' +
        'MUST read that link and MUST NOT guess a path from `href`, so the layer is skipped ' +
        'rather than drawn from a guessed URL.'
    };
  }
  /*
   * `URL` percent-encodes the braces (`{z}` becomes `%7Bz%7D`), which hands
   * TileLayer a URL with no placeholders left to fill and fetches a 404 per
   * tile. Resolve the relative href, then put the braces back.
   */
  const template = new URL(itemLink.href, source.href)
    .toString()
    .replace(/%7B/g, '{')
    .replace(/%7D/g, '}')
    .replace(/\{tileMatrixSetId\}/gi, tms)
    .replace(/\{tileMatrix\}/gi, '{z}')
    .replace(/\{tileRow\}/gi, '{y}')
    .replace(/\{tileCol\}/gi, '{x}');

  const limits = doc.tileMatrixSetLimits
    ?.map((l) => Number(l.tileMatrix))
    .filter((n) => Number.isFinite(n));
  const declaredVector =
    source.data_type === 'vector' || doc.dataType === 'vector' || /\.(pbf|mvt)/.test(template);

  diagnostics.push({
    scope,
    kind: 'approximated',
    construct: 'ogc-tiles',
    message:
      'the tile template is taken from the tileset document`s templated `item` link and its ' +
      '{tileMatrix}/{tileRow}/{tileCol} placeholders are mapped to {z}/{y}/{x}. That mapping ' +
      'is only valid because the matrix set is WebMercatorQuad and its matrix ids are the ' +
      'zoom levels; nothing in the map document guarantees either.'
  });

  return finishXyz(
    [template],
    {
      format: declaredVector ? 'mvt' : 'png',
      min_tile_zoom: limits && limits.length ? Math.min(...limits) : undefined,
      max_tile_zoom: limits && limits.length ? Math.max(...limits) : undefined
    },
    scope,
    diagnostics
  );
}

/* ------------------------------------------------------------------ *
 * WMS / WMTS
 * ------------------------------------------------------------------ */

export function openWms(
  source: Source & {
    href: string;
    layers: string[];
    styles?: string[];
    format?: string;
    transparent?: boolean;
    dimensions?: Record<string, string>;
  },
  scope: string,
  diagnostics: Diagnostic[]
): TiledSource {
  diagnostics.push({
    scope,
    kind: 'approximated',
    construct: 'wms',
    message:
      'WMS tiles are requested as 256px EPSG:3857 GetMap calls at WMS 1.3.0 without reading ' +
      'GetCapabilities. Servers that do not advertise EPSG:3857, the requested format, or the ' +
      'given dimensions will refuse. The document cannot say which they support.'
  });
  const sep = source.href.includes('?') ? '&' : '?';
  const dims = Object.entries(source.dimensions ?? {})
    .map(([k, v]) => `&${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('');
  const base =
    `${source.href}${sep}service=WMS&request=GetMap&version=1.3.0&crs=EPSG:3857` +
    `&layers=${encodeURIComponent(source.layers.join(','))}` +
    `&styles=${encodeURIComponent((source.styles ?? []).join(','))}` +
    `&format=${encodeURIComponent(source.format ?? 'image/png')}` +
    `&transparent=${source.transparent ?? true}&width=256&height=256${dims}`;

  return {
    kind: 'raster-tiles',
    minZoom: 0,
    maxZoom: 22,
    tileSize: 256,
    getTileImage: async (z, x, y) => {
      const bbox = tileBounds3857(z, x, y);
      const res = await fetch(`${base}&bbox=${bbox.join(',')}`);
      if (!res.ok) return null;
      return createImageBitmap(await res.blob());
    }
  };
}

/**
 * `wmts`. With a `template` this is an XYZ source in WMTS clothing: the
 * spec's way out of the capabilities fetch ("A client with a `template`
 * SHOULD use it and skip the capabilities document"). Without one, a client
 * "MUST fetch capabilities or report the layer skipped" — this one skips,
 * because parsing GetCapabilities XML is the second specification the map
 * spec's opening promise rules out.
 */
export function openWmts(
  source: Source & {
    href?: string;
    layer?: string;
    style?: string;
    format?: string;
    tile_matrix_set?: string;
    template?: string;
    dimensions?: Record<string, string>;
  },
  scope: string,
  diagnostics: Diagnostic[]
): TiledSource {
  if (!source.template) {
    diagnostics.push({
      scope,
      kind: 'skipped',
      construct: 'wmts',
      message:
        'this `wmts` source gives no `template`, so a client must fetch and parse WMTS ' +
        'GetCapabilities XML to build a tile URL. That is a second specification to implement, ' +
        'which the map spec`s own opening promise rules out, and it is not implemented here. ' +
        'The layer is skipped; publishers SHOULD supply `template` where the service offers a ' +
        'RESTful binding.'
    });
    return { kind: 'unsupported', reason: 'wmts without `template` needs a GetCapabilities parse' };
  }

  const filled = fillWmtsTemplate(source.template, source);
  if (filled.unresolved.length > 0) {
    diagnostics.push({
      scope,
      kind: 'skipped',
      construct: 'wmts.template',
      message:
        `the template still has unfilled placeholder(s) ${filled.unresolved.join(', ')} after ` +
        'the tile indices, `style`, `tile_matrix_set` and `dimensions` were substituted. ' +
        'Nothing in the document says what they hold, so the layer is skipped rather than ' +
        'fetched as a literal URL.'
    });
    return { kind: 'unsupported', reason: `unfilled template placeholders: ${filled.unresolved.join(', ')}` };
  }

  const tms = source.tile_matrix_set ?? 'WebMercatorQuad';
  if (!/^(WebMercatorQuad|GoogleMapsCompatible)/i.test(tms)) {
    diagnostics.push({
      scope,
      kind: 'skipped',
      construct: 'wmts.tile_matrix_set',
      message:
        `tile matrix set "${tms}" is not the Web Mercator quadtree. deck.gl's TileLayer indexes ` +
        'tiles in that quadtree only, and the template maps {TileMatrix}/{TileRow}/{TileCol} ' +
        'onto it, so another matrix set would index the wrong tiles.'
    });
    return { kind: 'unsupported', reason: `tile_matrix_set "${tms}" is not Web Mercator` };
  }

  diagnostics.push({
    scope,
    kind: 'loaded',
    construct: 'wmts.template',
    message:
      `used the RESTful \`template\` and skipped GetCapabilities; ` +
      `{TileMatrix}/{TileRow}/{TileCol} map onto {z}/{y}/{x} of the ${tms} matrix set.`
  });

  // `GoogleMapsCompatible_Level9` and friends are WebMercatorQuad truncated at
  // that level; the suffix is the only statement of it the document carries.
  const level = /_Level(\d+)\b/i.exec(tms);

  return finishXyz(
    [filled.url],
    {
      format: wmtsFormat(source.format),
      max_tile_zoom: level ? Number(level[1]) : undefined
    },
    scope,
    diagnostics
  );
}

/** `image/jpeg` → `jpeg`. A client without `format` asks for `image/png`. */
function wmtsFormat(format: string | undefined): string {
  if (!format) return 'png';
  const sub = format.includes('/') ? format.split('/')[1]! : format;
  return sub === 'jpg' ? 'jpeg' : sub;
}

/**
 * Turn a WMTS RESTful template into an XYZ one.
 *
 * The three tile placeholders become `{z}`, `{y}` and `{x}` — note the order:
 * `{TileRow}` is the *row*, which is `{y}`. Everything else the template names
 * is filled from the fields that can hold it (`style`, `tile_matrix_set`,
 * `layer`) and then from `dimensions`, which is what that field is for.
 */
export function fillWmtsTemplate(
  template: string,
  source: {
    layer?: string;
    style?: string;
    tile_matrix_set?: string;
    dimensions?: Record<string, string>;
  }
): { url: string; unresolved: string[] } {
  const known = new Map<string, string>([
    ['tilematrix', '{z}'],
    ['tilerow', '{y}'],
    ['tilecol', '{x}'],
    ['z', '{z}'],
    ['y', '{y}'],
    ['x', '{x}'],
    ['s', '{s}']
  ]);
  if (source.style) known.set('style', source.style);
  if (source.tile_matrix_set) known.set('tilematrixset', source.tile_matrix_set);
  if (source.layer) known.set('layer', source.layer);
  for (const [k, v] of Object.entries(source.dimensions ?? {})) known.set(k.toLowerCase(), v);

  const unresolved: string[] = [];
  const url = template.replace(/\{([^{}]*)\}/g, (whole, name: string) => {
    const hit = known.get(name.toLowerCase());
    if (hit !== undefined) return hit;
    unresolved.push(whole);
    return whole;
  });
  return { url, unresolved };
}

const HALF = 20037508.342789244;

export function tileBounds3857(z: number, x: number, y: number): [number, number, number, number] {
  const size = (HALF * 2) / Math.pow(2, z);
  const minx = -HALF + x * size;
  const maxy = HALF - y * size;
  return [minx, maxy - size, minx + size, maxy];
}
