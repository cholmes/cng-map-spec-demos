/**
 * Cloud-Optimized GeoTIFF, rendered client-side.
 *
 * The spec is emphatic that `cog` render parameters are "portrayal hints,
 * not a service contract" and names no tiler, so a conforming client has to
 * read the GeoTIFF itself. `@loaders.gl/raster`'s `GeoTIFFRasterSource` does
 * the range reads, overview selection and decode; this module does the
 * portrayal — band selection, rescale, nodata and colormaps — and hands
 * `ImageData` to a deck.gl `BitmapLayer` through a `TileLayer`.
 *
 * The hard limit: `GeoTIFFRasterSource` v1 refuses to reproject, so only
 * COGs already in EPSG:4326 or EPSG:3857 can be drawn. See the README.
 */

import type { CogSource, Diagnostic } from '../types.js';
import { buildLut, explicitColormap, hasColormap, KNOWN_COLORMAPS } from './colormaps.js';

export interface CogTileSource {
  kind: 'cog-tiles';
  getTileImage: (
    z: number,
    x: number,
    y: number,
    bounds: [number, number, number, number]
  ) => Promise<ImageData | null>;
  minZoom: number;
  maxZoom: number;
  extent: [number, number, number, number];
  tileSize: number;
}

export interface CogUnsupported {
  kind: 'unsupported';
  reason: string;
  /** `skipped` (a fact about this client) or `failed` (one about the server). */
  status?: 'skipped' | 'failed';
}

const HALF = 20037508.342789244;
const TILE = 256;

/**
 * loaders.gl types `metadata.crs` as a string *or* a CRS definition object,
 * and ships a bare `"EPSG:4326"` string in practice. Normalise both.
 */
export function crsCode(crs: unknown): string {
  if (typeof crs === 'string') return crs;
  if (crs && typeof crs === 'object') {
    const c = crs as { id?: { authority?: string; code?: string | number }; name?: string };
    if (c.id?.authority && c.id.code !== undefined) return `${c.id.authority}:${c.id.code}`;
    if (c.name) return c.name;
  }
  return 'EPSG:4326';
}

const toMercator = (lon: number, lat: number): [number, number] => [
  (lon * HALF) / 180,
  (Math.log(Math.tan(((90 + Math.min(85.05112878, Math.max(-85.05112878, lat))) * Math.PI) / 360)) /
    (Math.PI / 180)) *
    (HALF / 180)
];

const fromMercator = (x: number, y: number): [number, number] => [
  (x / HALF) * 180,
  (Math.atan(Math.exp(((y / HALF) * 180 * Math.PI) / 180)) * 360) / Math.PI - 90
];

/**
 * Render-extension parameters this implementation honours, and those it
 * does not. Reported per layer so the demo can show them.
 */
export const COG_PARAMETERS = {
  honoured: ['bidx', 'rescale', 'nodata', 'colormap_name', 'colormap', 'resampling'],
  dropped: {
    expression:
      'a band-math expression language the render extension borrows from rio-tiler; ' +
      'implementing it is a parser project, not a portrayal mapping',
    color_formula:
      'a gamma/saturation/sigmoidal operator chain, also rio-tiler-specific, with no ' +
      'normative grammar in the render extension'
  }
};

/**
 * `resampling` is one of the four render parameters a COG-rendering client
 * MUST honour, and "a client that cannot honour one of the four MUST report
 * the layer as approximated, naming it". GeoTIFFRasterSource offers nearest
 * and bilinear only, so cubic, lanczos, average and the rest were silently
 * bilinear — the same loss the GPU path already reports.
 */
export function resampleMethodFor(
  resampling: string | undefined,
  scope: string,
  diagnostics: Diagnostic[]
): 'nearest' | 'bilinear' {
  if (resampling && !['nearest', 'bilinear'].includes(resampling)) {
    diagnostics.push({
      scope,
      kind: 'approximated',
      construct: 'resampling',
      message:
        `resampling "${resampling}" is not available in this reader (nearest and bilinear ` +
        'only); bilinear is used.'
    });
  }
  return resampling === 'nearest' ? 'nearest' : 'bilinear';
}

export async function openCog(
  source: CogSource,
  scope: string,
  diagnostics: Diagnostic[]
): Promise<CogTileSource | CogUnsupported> {
  const { GeoTIFFRasterSource } = await import('@loaders.gl/raster/geotiff/bundled');

  for (const [key, reason] of Object.entries(COG_PARAMETERS.dropped)) {
    if (key in source) {
      diagnostics.push({ scope, kind: 'approximated', construct: key, message: reason });
    }
  }

  const raster = new GeoTIFFRasterSource(source.href, {
    geotiff: {
      resampleMethod: resampleMethodFor(source.resampling, scope, diagnostics),
      rangeCacheProps: { maxEntries: 256, maxBytes: 32 << 20 }
    }
  });

  const md = await raster.getMetadata();
  const crs = crsCode(md.crs);
  const bb = md.boundingBox as [[number, number], [number, number]] | undefined;
  if (!bb) {
    return { kind: 'unsupported', reason: 'the GeoTIFF has no georeferencing', status: 'failed' };
  }

  const is4326 = /(^|:)4326$/.test(crs) || /CRS84/i.test(crs);
  const is3857 = /(^|:)(3857|900913)$/.test(crs);
  if (!is4326 && !is3857) {
    diagnostics.push({
      scope,
      kind: 'skipped',
      construct: `cog CRS ${crs}`,
      message:
        `the COG is in ${crs}. GeoTIFFRasterSource v1 refuses a request whose CRS differs ` +
        'from the source CRS ("does not support reprojection"), and the map document gives a ' +
        'client no way to ask for a reprojected delivery, so the layer is skipped. Only ' +
        'EPSG:4326 and EPSG:3857 COGs render here.'
    });
    return { kind: 'unsupported', reason: `unsupported COG CRS ${crs}` };
  }

  const extent: [number, number, number, number] = is4326
    ? [bb[0][0], bb[0][1], bb[1][0], bb[1][1]]
    : (() => {
        const [w, s] = fromMercator(bb[0][0], bb[0][1]);
        const [e, n] = fromMercator(bb[1][0], bb[1][1]);
        return [w, s, e, n] as [number, number, number, number];
      })();

  if (is4326) {
    diagnostics.push({
      scope,
      kind: 'approximated',
      construct: 'cog reprojection',
      message:
        'the COG is in EPSG:4326 and is sampled on a latitude-linear grid, then stretched onto ' +
        'a Web Mercator tile. Within a tile the error is sub-pixel above about zoom 6; below ' +
        'that the vertical stretch is visible.'
    });
  }

  /* ---- portrayal setup ---- */
  const bandIndex = Math.max(0, (source.bidx?.[0] ?? 1) - 1);
  const bandCount = md.bandCount ?? 1;
  const bands = source.bidx?.length === 3 ? source.bidx.map((b) => b - 1) : [bandIndex];
  if (source.bidx && source.bidx.length > 1 && source.bidx.length !== 3) {
    diagnostics.push({
      scope,
      kind: 'approximated',
      construct: 'bidx',
      message: `bidx names ${source.bidx.length} bands; only 1 (colormapped) or 3 (RGB) are handled, using band ${bandIndex + 1}`
    });
  }

  const rgb = bands.length === 3;
  const rescale = source.rescale ?? [];
  const nodata = typeof source.nodata === 'number' ? source.nodata : (md.noData ?? null);

  let lut: Uint8ClampedArray | null = null;
  let explicit: Map<number, [number, number, number, number]> | null = null;
  if (source.colormap) {
    explicit = explicitColormap(source.colormap as never) as never;
  } else if (source.colormap_name) {
    if (!hasColormap(source.colormap_name)) {
      diagnostics.push({
        scope,
        kind: 'approximated',
        construct: 'colormap_name',
        message:
          `colormap_name "${source.colormap_name}" is not one this client ships, so viridis is ` +
          `substituted. The render extension names ramps without defining them; known here: ` +
          KNOWN_COLORMAPS.join(', ')
      });
    }
    lut = buildLut(source.colormap_name);
  } else if (!rgb && bandCount >= 3) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'cog',
      message: `${bandCount}-band COG with no bidx and no colormap; drawing band 1 in greyscale`
    });
    lut = buildLut('gray');
  } else if (!rgb) {
    // A single band and no ramp asked for is greyscale, and the panel should
    // say so: "why is this one grey when the next one is not" is a question
    // about the *document*, not about the client.
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'colormap_name',
      message:
        'the source names no colormap_name, so the single band is drawn in greyscale. A ramp ' +
        'is a portrayal decision the document has to make; this client does not invent one.'
    });
    lut = buildLut('gray');
  }

  if (!source.rescale && !explicit) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'rescale',
      message:
        `no rescale given; the ${md.dtype} range is assumed to be ` +
        `${md.dtype === 'uint8' ? '0-255' : 'the per-tile min/max'}, which means the ramp ` +
        'shifts as you pan. A default stretch is a portrayal decision the document does not make.'
    });
  }

  const source3857 = is3857;

  return {
    kind: 'cog-tiles',
    minZoom: 0,
    maxZoom: 22,
    extent,
    tileSize: TILE,
    getTileImage: async (_z, _x, _y, tileBounds) => {
      const [west, south, east, north] = tileBounds;
      if (east < extent[0] || west > extent[2] || north < extent[1] || south > extent[3]) {
        return null;
      }
      const requestBounds: [[number, number], [number, number]] = source3857
        ? [toMercator(west, south), toMercator(east, north)]
        : [
            [west, south],
            [east, north]
          ];
      let data;
      try {
        data = await raster.getRasterForRegion({
          bounds: requestBounds,
          crs,
          width: TILE,
          height: TILE,
          bands
        } as never);
      } catch {
        return null;
      }
      return colorize(data as never, { rgb, lut, explicit, rescale, nodata, dtype: md.dtype });
    }
  };
}

interface ColorizeOptions {
  rgb: boolean;
  lut: Uint8ClampedArray | null;
  explicit: Map<number, [number, number, number, number]> | null;
  rescale: Array<[number, number]>;
  nodata: number | null;
  dtype?: string;
}

interface RasterRegion {
  data: ArrayLike<number> | Array<ArrayLike<number>>;
  width: number;
  height: number;
  validityMasks?: Array<ArrayLike<number>> | null;
}

/** Band samples -> RGBA pixels, honouring rescale / nodata / colormap. */
export function colorize(region: RasterRegion, opts: ColorizeOptions): ImageData | null {
  const { width, height } = region;
  if (!width || !height) return null;
  const bandsData = (Array.isArray(region.data) ? region.data : [region.data]) as Array<
    ArrayLike<number>
  >;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const mask = region.validityMasks?.[0];

  const domainFor = (i: number): [number, number] => {
    const r = opts.rescale[i] ?? opts.rescale[0];
    if (r) return [r[0], r[1]];
    if (opts.dtype === 'uint8') return [0, 255];
    return autoDomain(bandsData[i]!, opts.nodata);
  };

  if (opts.rgb && bandsData.length >= 3) {
    const domains = [domainFor(0), domainFor(1), domainFor(2)];
    for (let p = 0; p < width * height; p++) {
      if (mask && mask[p] === 0) continue;
      let valid = true;
      for (let c = 0; c < 3; c++) {
        const v = bandsData[c]![p]!;
        if (opts.nodata !== null && v === opts.nodata) {
          valid = false;
          break;
        }
        const [lo, hi] = domains[c]!;
        rgba[p * 4 + c] = ((v - lo) / (hi - lo || 1)) * 255;
      }
      rgba[p * 4 + 3] = valid ? 255 : 0;
    }
    return new ImageData(rgba, width, height);
  }

  const band = bandsData[0]!;
  const [lo, hi] = domainFor(0);
  const span = hi - lo || 1;
  for (let p = 0; p < width * height; p++) {
    if (mask && mask[p] === 0) continue;
    const v = band[p]!;
    if (opts.nodata !== null && v === opts.nodata) continue;
    if (opts.explicit) {
      const c = opts.explicit.get(v);
      if (!c) continue;
      rgba[p * 4] = c[0];
      rgba[p * 4 + 1] = c[1];
      rgba[p * 4 + 2] = c[2];
      rgba[p * 4 + 3] = c[3];
      continue;
    }
    const t = Math.max(0, Math.min(255, Math.round(((v - lo) / span) * 255)));
    const lut = opts.lut;
    if (lut) {
      rgba[p * 4] = lut[t * 3]!;
      rgba[p * 4 + 1] = lut[t * 3 + 1]!;
      rgba[p * 4 + 2] = lut[t * 3 + 2]!;
    } else {
      rgba[p * 4] = t;
      rgba[p * 4 + 1] = t;
      rgba[p * 4 + 2] = t;
    }
    rgba[p * 4 + 3] = 255;
  }
  return new ImageData(rgba, width, height);
}

function autoDomain(band: ArrayLike<number>, nodata: number | null): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  const step = Math.max(1, Math.floor(band.length / 4096));
  for (let i = 0; i < band.length; i += step) {
    const v = band[i]!;
    if (nodata !== null && v === nodata) continue;
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1];
  return [lo, hi];
}

/** WebMercatorQuad tile -> `[west, south, east, north]` in WGS 84. */
export function tileBoundsWgs84(z: number, x: number, y: number): [number, number, number, number] {
  const n = Math.pow(2, z);
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const latOf = (ty: number): number =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  return [west, latOf(y + 1), east, latOf(y)];
}
