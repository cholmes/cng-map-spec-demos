/**
 * Cloud-Optimized GeoTIFF, portrayed on the GPU.
 *
 * The CPU path in `cog.ts` reads a Web Mercator window per tile with
 * `@loaders.gl/raster` and then walks every pixel in JavaScript to turn band
 * samples into RGBA. This module does the same portrayal as a chain of
 * fragment-shader modules instead: Development Seed's
 * `@developmentseed/deck.gl-geotiff` reads the COG's *native* tiles,
 * `@developmentseed/deck.gl-raster` reprojects them with an adaptive mesh, and
 * the band samples never leave the GPU as anything but textures.
 *
 * Two things follow from that, and both are visible in the demo:
 *
 * - **Reprojection is real.** The CPU path can only draw EPSG:4326 and
 *   EPSG:3857 COGs, because `GeoTIFFRasterSource` refuses to reproject. This
 *   path reprojects any CRS the file declares, so the UTM scenes that are most
 *   of the world's COGs finally draw.
 * - **`rescale` is a uniform.** Changing it re-renders; it does not refetch or
 *   recolour a single tile.
 *
 * The CPU path stays, and `planCogGpu` is the thing that decides between them:
 * anything this chain cannot reproduce *exactly* — signed or floating-point
 * samples, an explicit `colormap`, an auto-stretched non-8-bit band — is sent
 * back to `cog.ts` so that the portrayal the document asks for is the
 * portrayal it gets. See the README's COG section.
 */

import type { CogSource, Diagnostic } from '../types.js';
import { buildLut, hasColormap, KNOWN_COLORMAPS } from './colormaps.js';

/* ------------------------------------------------------------------ *
 * Structural types
 *
 * The deck.gl-raster module objects are `const`-asserted literals with
 * exact shapes, and luma.gl's `Texture`/`Device` carry a great deal of
 * surface we do not touch. Describing only what this module uses keeps the
 * planner testable without a GPU.
 * ------------------------------------------------------------------ */

/** A luma.gl `Texture`, as far as this module is concerned. */
export interface GpuTexture {
  destroy(): void;
}

/** One step of a deck.gl-raster render pipeline. */
export interface RasterModuleLike {
  module: { name: string };
  props?: Record<string, unknown>;
}

export const COG_GPU_PARAMETERS = {
  honoured: ['bidx', 'rescale', 'nodata', 'colormap_name', 'resampling'],
  /** Handed back to the CPU path rather than approximated. */
  deferred: ['colormap']
};

/* ------------------------------------------------------------------ *
 * The planner — pure, and the part under test
 * ------------------------------------------------------------------ */

/** What the file says about itself, read from the TIFF tags. */
export interface CogFileFacts {
  /** `SampleFormat`, normalised. Only `uint` can be sampled as a unorm texture. */
  sampleFormat: 'uint' | 'int' | 'float' | 'unknown';
  /** Bits per sample; all samples must agree. */
  bitsPerSample: number;
  /** Samples per pixel in the file. */
  samplesPerPixel: number;
  /** `GDAL_NODATA`, when the file carries it. */
  fileNodata: number | null;
}

/** A note the planner wants the layer to report, in `Diagnostic`'s shape. */
export interface PlanNote {
  kind: Diagnostic['kind'];
  construct: string;
  message: string;
}

export type CogGpuPlan =
  | {
      kind: 'cpu';
      /** Why the GPU chain cannot reproduce this portrayal exactly. */
      reason: string;
      notes: PlanNote[];
    }
  | {
      kind: 'gpu';
      /** Zero-based band indices to upload, in RGB order (1 or 3 of them). */
      bands: number[];
      /** `[min, max]` in *texture* units (0-1), or `null` for the identity. */
      rescale01: [number, number] | null;
      /** The nodata sentinel in texture units, or `null`. */
      nodata01: number | null;
      /** A 256-entry RGB ramp to sample, or `null` for plain greyscale. */
      lut: Uint8ClampedArray | null;
      /** Texture magnification filter, from `resampling`. */
      filter: 'nearest' | 'linear';
      notes: PlanNote[];
    };

/**
 * The full-scale value of one sample: what a `*unorm` texture divides by, so
 * that data units and texture units convert with a single factor.
 */
export const unormScale = (bitsPerSample: number): number => 2 ** bitsPerSample - 1;

/**
 * Decide whether the GPU chain can draw this `cog` source exactly, and with
 * what parameters.
 *
 * Every `cpu` result is a *correctness* decision, not a performance one: the
 * CPU path is the reference implementation of the spec's portrayal hints, and
 * this returns to it whenever the shader chain would render something else.
 */
export function planCogGpu(source: CogSource, facts: CogFileFacts): CogGpuPlan {
  const notes: PlanNote[] = [];

  /* ---- band selection ---- */
  const requested = source.bidx;
  let bands: number[];
  if (!requested || requested.length === 0) {
    bands = facts.samplesPerPixel >= 3 ? [0, 1, 2] : [0];
    if (facts.samplesPerPixel >= 3) {
      notes.push({
        kind: 'loaded',
        construct: 'bidx',
        message: `no bidx given; drawing bands 1-3 of this ${facts.samplesPerPixel}-band COG as RGB`
      });
    }
  } else if (requested.length === 1 || requested.length === 3) {
    bands = requested.map((b) => b - 1);
  } else {
    bands = [requested[0]! - 1];
    notes.push({
      kind: 'approximated',
      construct: 'bidx',
      message: `bidx names ${requested.length} bands; only 1 (colormapped) or 3 (RGB) are handled, using band ${bands[0]! + 1}`
    });
  }
  if (bands.some((b) => b < 0 || b >= facts.samplesPerPixel)) {
    return {
      kind: 'cpu',
      reason: `bidx names a band outside the file's ${facts.samplesPerPixel}`,
      notes
    };
  }
  const rgb = bands.length === 3;

  /* ---- sample format ----
   *
   * `sint`, `uint` and `float` textures are read in the shader with
   * `isampler2D`/`usampler2D`, which deck.gl-raster's modules do not declare;
   * only `*unorm` formats sample through the `sampler2D` they inject. */
  if (facts.sampleFormat !== 'uint') {
    return {
      kind: 'cpu',
      reason: `${facts.sampleFormat}-sample COGs are read as non-normalised textures, which the shader chain cannot sample`,
      notes
    };
  }
  if (![8, 16].includes(facts.bitsPerSample)) {
    return {
      kind: 'cpu',
      reason: `${facts.bitsPerSample}-bit samples have no normalised texture format`,
      notes
    };
  }
  const scale = unormScale(facts.bitsPerSample);

  /* ---- colormaps ----
   *
   * `colormap` is an exact value -> RGBA table. Reproducing an exact integer
   * lookup through a 256-texel ramp is only safe for 8-bit data and still
   * rounds at the ends, so it goes to the CPU path, which does the lookup in
   * JavaScript exactly as written. */
  if (source.colormap) {
    return {
      kind: 'cpu',
      reason: 'an explicit colormap is an exact value lookup; the CPU path does it without rounding',
      notes
    };
  }

  let lut: Uint8ClampedArray | null = null;
  if (source.colormap_name) {
    if (rgb) {
      notes.push({
        kind: 'approximated',
        construct: 'colormap_name',
        message:
          'colormap_name applies to a single band; bidx names three, so the ramp is ignored and the bands are drawn as RGB'
      });
    } else {
      if (!hasColormap(source.colormap_name)) {
        notes.push({
          kind: 'approximated',
          construct: 'colormap_name',
          message:
            `colormap_name "${source.colormap_name}" is not one this client ships, so viridis is ` +
            `substituted. The render extension names ramps without defining them; known here: ` +
            KNOWN_COLORMAPS.join(', ')
        });
      }
      lut = buildLut(source.colormap_name);
    }
  } else if (!rgb) {
    if (facts.samplesPerPixel >= 3) {
      notes.push({
        kind: 'loaded',
        construct: 'cog',
        message: `${facts.samplesPerPixel}-band COG with no bidx and no colormap; drawing band 1 in greyscale`
      });
    } else {
      // A single band and no ramp asked for is greyscale, and the panel
      // should say so: "why is this one grey when the next one is not" is a
      // question about the *document*, not about the client.
      notes.push({
        kind: 'loaded',
        construct: 'colormap_name',
        message:
          'the source names no colormap_name, so the single band is drawn in greyscale. A ramp ' +
          'is a portrayal decision the document has to make; this client does not invent one.'
      });
    }
    lut = buildLut('gray');
  }

  /* ---- rescale ----
   *
   * The CPU path's default when no rescale is given is the dtype's full range
   * for 8-bit data and a *per-tile* min/max otherwise. A unorm texture already
   * is the dtype's full range, so 8-bit needs no module at all; the per-tile
   * stretch has no shader equivalent and goes back to the CPU. */
  const given = source.rescale ?? [];
  let rescale01: [number, number] | null = null;
  if (given.length === 0) {
    if (facts.bitsPerSample !== 8) {
      return {
        kind: 'cpu',
        reason:
          'without rescale, a non-8-bit COG is stretched to each tile\u2019s own min/max, which a uniform cannot express',
        notes
      };
    }
    notes.push({
      kind: 'loaded',
      construct: 'rescale',
      message:
        'no rescale given; the uint8 range is assumed to be 0-255, which means the ramp ' +
        'shifts as you pan. A default stretch is a portrayal decision the document does not make.'
    });
  } else {
    const first = given[0]!;
    const differs = given.slice(0, bands.length).some((r) => r[0] !== first[0] || r[1] !== first[1]);
    if (differs) {
      notes.push({
        kind: 'approximated',
        construct: 'rescale',
        message:
          'rescale gives a different range per band, but the GPU rescale is one uniform pair ' +
          `applied to all channels; ${first[0]}-${first[1]} is used for every band`
      });
    }
    rescale01 = [first[0] / scale, first[1] / scale];
  }

  /* ---- nodata ---- */
  const declared = typeof source.nodata === 'number' ? source.nodata : null;
  const nodata = declared ?? facts.fileNodata;
  const nodata01 = nodata === null ? null : nodata / scale;

  /* ---- resampling ---- */
  const filter: 'nearest' | 'linear' = source.resampling === 'nearest' ? 'nearest' : 'linear';
  if (source.resampling && !['nearest', 'bilinear'].includes(source.resampling)) {
    notes.push({
      kind: 'approximated',
      construct: 'resampling',
      message: `resampling "${source.resampling}" has no texture-filter equivalent; bilinear is used`
    });
  }

  return { kind: 'gpu', bands, rescale01, nodata01, lut, filter, notes };
}

/* ------------------------------------------------------------------ *
 * The module chain — also pure, given the textures
 * ------------------------------------------------------------------ */

/** The deck.gl-raster modules this chain can use, injected for testability. */
export interface RasterModuleSet {
  CompositeBands: { name: string };
  MaskTexture: { name: string };
  FilterNoDataVal: { name: string };
  LinearRescale: { name: string };
  BlackIsZero: { name: string };
  Colormap: { name: string };
  buildCompositeBandsProps: (
    mapping: { r: string; g?: string; b?: string; a?: string },
    bands: Map<string, { texture: GpuTexture; uvTransform: [number, number, number, number] }>
  ) => Record<string, unknown>;
}

/** One tile's uploaded bands, in the order `plan.bands` names them. */
export interface TileBandTextures {
  textures: GpuTexture[];
  /** The file's validity mask for this tile, when it has one. */
  mask?: GpuTexture | null;
}

/**
 * Build the fragment-shader chain for one tile.
 *
 * Order is the whole argument of this function:
 *
 * 1. **CompositeBands** turns one texture per band into `color`, so the rest
 *    of the chain is channel arithmetic.
 * 2. **mask** and **nodata** discard before anything rescales, because
 *    `rescale` clamps and would fold the sentinel into the bottom of the ramp.
 * 3. **LinearRescale** maps the declared range onto 0-1.
 * 4. **BlackIsZero** or **Colormap** turns the single remaining channel into
 *    colour. They are mutually exclusive, and neither runs for RGB.
 */
export function cogRenderPipeline(
  plan: Extract<CogGpuPlan, { kind: 'gpu' }>,
  tile: TileBandTextures,
  modules: RasterModuleSet,
  colormapTexture: GpuTexture | null
): RasterModuleLike[] {
  const uv: [number, number, number, number] = [0, 0, 1, 1];
  const named = new Map<string, { texture: GpuTexture; uvTransform: [number, number, number, number] }>();
  tile.textures.forEach((texture, i) => named.set(`b${i}`, { texture, uvTransform: uv }));

  const mapping =
    plan.bands.length === 3 ? { r: 'b0', g: 'b1', b: 'b2' } : { r: 'b0' };

  const chain: RasterModuleLike[] = [
    { module: modules.CompositeBands, props: modules.buildCompositeBandsProps(mapping, named) }
  ];

  if (tile.mask) {
    chain.push({ module: modules.MaskTexture, props: { maskTexture: tile.mask } });
  }
  if (plan.nodata01 !== null) {
    chain.push({ module: modules.FilterNoDataVal, props: { value: plan.nodata01 } });
  }
  if (plan.rescale01) {
    chain.push({
      module: modules.LinearRescale,
      props: { rescaleMin: plan.rescale01[0], rescaleMax: plan.rescale01[1] }
    });
  }
  if (plan.bands.length === 1) {
    if (plan.lut && colormapTexture) {
      chain.push({
        module: modules.Colormap,
        props: { colormapTexture, colormapIndex: 0, reversed: false }
      });
    } else {
      chain.push({ module: modules.BlackIsZero });
    }
  }
  return chain;
}

/**
 * A 256x1 `ImageData` holding one ramp, ready for
 * `createColormapTexture`, which wants a 256-wide sprite with one ramp
 * per row.
 */
export function lutToImageData(lut: Uint8ClampedArray): ImageData {
  const rgba = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    rgba[i * 4] = lut[i * 3]!;
    rgba[i * 4 + 1] = lut[i * 3 + 1]!;
    rgba[i * 4 + 2] = lut[i * 3 + 2]!;
    rgba[i * 4 + 3] = 255;
  }
  return new ImageData(rgba, 256, 1);
}

/**
 * Pull one band out of a pixel-interleaved tile.
 *
 * `fetchTile` hands back band-separate arrays for most COGs, but a
 * pixel-interleaved decoder (JPEG, for one) does not, and CompositeBands
 * samples the red channel of a single-channel texture per band.
 */
export function deinterleaveBand<T extends { length: number; [i: number]: number }>(
  data: T,
  bandCount: number,
  band: number,
  out: T
): T {
  for (let p = 0, n = out.length; p < n; p++) out[p] = data[p * bandCount + band]!;
  return out;
}

/* ------------------------------------------------------------------ *
 * Opening the file and feeding the layer
 * ------------------------------------------------------------------ */

/** One tile, as `getTileData` leaves it for `renderTile`. */
export interface CogGpuTileData {
  width: number;
  height: number;
  byteLength: number;
  textures: GpuTexture[];
  mask: GpuTexture | null;
}

/**
 * An opened COG, with the three callbacks `COGLayer` needs. `cog` is the
 * opened `COGSource`; `layers.ts` passes it straight back as the layer's
 * `source` without looking inside it.
 */
export interface CogGpuSource {
  kind: 'cog-gpu';
  cog: unknown;
  extent: [number, number, number, number];
  getTileData: (image: unknown, options: unknown) => Promise<CogGpuTileData>;
  renderTile: (data: CogGpuTileData) => { renderPipeline: RasterModuleLike[] } | null;
  onTileUnload: (tile: { data?: CogGpuTileData | null }) => void;
  /** Releases the shared colormap texture when the layer goes away. */
  dispose: () => void;
}

/* ------------------------------------------------------------------ *
 * The escape hatch
 * ------------------------------------------------------------------ */

let gpuEnabled = true;

/** Whether `cog` sources try the GPU chain before the CPU one. */
export const cogGpuEnabled = (): boolean => gpuEnabled;

/**
 * Turn the GPU chain off, so every `cog` source takes the CPU path.
 *
 * This exists to compare the two renderers against each other: the demo puts
 * it on `window` so a reload with it off draws the same documents through
 * `colorize`.
 */
export function setCogGpuEnabled(on: boolean): void {
  gpuEnabled = on;
}

/** Whether this browser can run the shader chain at all. */
export function hasWebgl2(): boolean {
  try {
    return Boolean(document.createElement('canvas').getContext('webgl2'));
  } catch {
    return false;
  }
}

const SAMPLE_FORMATS: Record<number, CogFileFacts['sampleFormat']> = {
  1: 'uint',
  2: 'int',
  3: 'float'
};

/**
 * Open a COG for the GPU path, or return `null` to mean "use the CPU path".
 *
 * `null` is returned for every reason the chain cannot be used — no WebGL2,
 * the module failing to load, a portrayal the shaders cannot reproduce, or
 * the file itself failing to open — and each one pushes a diagnostic naming
 * the fallback, because a silently different renderer is the thing this
 * project exists to not do.
 */
export async function openCogGpu(
  source: CogSource,
  scope: string,
  diagnostics: Diagnostic[]
): Promise<CogGpuSource | null> {
  const fallback = (message: string): null => {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'cog GPU portrayal',
      message: `${message}; falling back to the CPU colorize path`
    });
    return null;
  };

  if (!hasWebgl2()) return fallback('this browser has no WebGL2 context');

  let geotiffModule: typeof import('@developmentseed/deck.gl-geotiff');
  let rasterModules: typeof import('@developmentseed/deck.gl-raster/gpu-modules');
  try {
    [geotiffModule, rasterModules] = await Promise.all([
      import('@developmentseed/deck.gl-geotiff'),
      import('@developmentseed/deck.gl-raster/gpu-modules')
    ]);
  } catch (err) {
    return fallback(
      `the GPU raster modules failed to load (${err instanceof Error ? err.message : String(err)})`
    );
  }

  let cog: Awaited<ReturnType<typeof geotiffModule.COGSource.open>>;
  try {
    cog = await geotiffModule.COGSource.open(source.href);
  } catch (err) {
    return fallback(
      `the COG could not be opened for GPU portrayal (${err instanceof Error ? err.message : String(err)})`
    );
  }

  const tags = cog.geotiff.cachedPrimaryImageTags;
  const facts: CogFileFacts = {
    sampleFormat: SAMPLE_FORMATS[tags.sampleFormat?.[0] ?? 1] ?? 'unknown',
    bitsPerSample: tags.bitsPerSample?.[0] ?? 8,
    samplesPerPixel: tags.samplesPerPixel ?? 1,
    fileNodata: tags.nodata ?? null
  };

  const plan = planCogGpu(source, facts);
  for (const n of plan.notes) diagnostics.push({ scope, ...n });
  if (plan.kind === 'cpu') return fallback(plan.reason);

  diagnostics.push({
    scope,
    kind: 'loaded',
    construct: 'cog reprojection',
    message:
      'the COG is reprojected on the GPU: deck.gl-raster meshes each native tile and warps it ' +
      'into Web Mercator, so any CRS the file declares is drawn, and rescale is a shader uniform ' +
      'rather than a per-pixel pass in JavaScript.'
  });

  const { west, south, east, north } = cog.geographicBounds;

  /* The ramp is one texture for the whole layer, built on the first tile
   * because that is the first moment a Device exists. */
  let colormapTexture: GpuTexture | null = null;

  const sampler = { minFilter: plan.filter, magFilter: plan.filter } as const;
  const nearest = { minFilter: 'nearest', magFilter: 'nearest' } as const;
  const bits = facts.bitsPerSample;

  const getTileData = async (image: unknown, options: unknown): Promise<CogGpuTileData> => {
    const { device, x, y, pool, signal } = options as {
      device: GpuDevice;
      x: number;
      y: number;
      pool: unknown;
      signal?: AbortSignal;
    };
    const tile = await (
      image as {
        fetchTile: (
          x: number,
          y: number,
          o: { boundless: boolean; pool: unknown; signal?: AbortSignal }
        ) => Promise<{ array: RasterArrayLike }>;
      }
    ).fetchTile(x, y, { boundless: false, pool, signal });

    const array = tile.array;
    const { width, height } = array;
    if (!colormapTexture && plan.lut) {
      colormapTexture = rasterModules.createColormapTexture(
        device as never,
        lutToImageData(plan.lut)
      ) as unknown as GpuTexture;
    }

    let byteLength = 0;
    const textures = plan.bands.map((band) => {
      const raw = bandSamples(array, band);
      const { format, data } = unormUpload(device, bits, raw);
      byteLength += data.byteLength;
      return device.createTexture({
        data,
        format,
        width,
        height,
        sampler: device.isTextureFormatFilterable(format) ? sampler : nearest
      });
    });

    let mask: GpuTexture | null = null;
    if (array.mask) {
      mask = device.createTexture({
        data: array.mask,
        format: 'r8unorm',
        width,
        height,
        sampler: nearest
      });
      byteLength += array.mask.byteLength;
    }

    return { width, height, byteLength, textures, mask };
  };

  const modules: RasterModuleSet = {
    CompositeBands: rasterModules.CompositeBands,
    MaskTexture: rasterModules.MaskTexture,
    FilterNoDataVal: rasterModules.FilterNoDataVal,
    LinearRescale: rasterModules.LinearRescale,
    BlackIsZero: rasterModules.BlackIsZero,
    Colormap: rasterModules.Colormap,
    buildCompositeBandsProps: rasterModules.buildCompositeBandsProps as never
  };

  return {
    kind: 'cog-gpu',
    cog,
    extent: [west, south, east, north],
    getTileData,
    renderTile: (data) =>
      data
        ? { renderPipeline: cogRenderPipeline(plan, data, modules, colormapTexture) }
        : null,
    onTileUnload: (tile) => {
      for (const t of tile.data?.textures ?? []) t.destroy();
      tile.data?.mask?.destroy();
    },
    dispose: () => {
      colormapTexture?.destroy();
      colormapTexture = null;
    }
  };
}

/* ---- the small pieces the runtime half needs ---- */

interface GpuDevice {
  createTexture(props: Record<string, unknown>): GpuTexture;
  isTextureFormatSupported(format: string): boolean;
  isTextureFormatFilterable(format: string): boolean;
}

type Samples = { length: number; byteLength: number; [i: number]: number };

interface RasterArrayLike {
  width: number;
  height: number;
  count: number;
  mask: Uint8Array | null;
  layout: 'band-separate' | 'pixel-interleaved';
  bands?: Samples[];
  data?: Samples;
}

/** One band's samples, whichever layout the decoder produced. */
export function bandSamples(array: RasterArrayLike, band: number): Samples {
  if (array.layout === 'band-separate') return array.bands![band]!;
  const interleaved = array.data!;
  const out = new (interleaved.constructor as new (n: number) => Samples)(
    array.width * array.height
  );
  return deinterleaveBand(interleaved, array.count, band, out);
}

/**
 * The normalised texture format for a band, with luma.gl's own fallback for
 * devices without `EXT_texture_norm16`: divide by 65535 and upload float32,
 * which the shader reads as the same 0-1 value.
 */
function unormUpload(
  device: GpuDevice,
  bits: number,
  raw: Samples
): { format: string; data: Samples } {
  if (bits === 8) return { format: 'r8unorm', data: raw };
  if (device.isTextureFormatSupported('r16unorm')) return { format: 'r16unorm', data: raw };
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw[i]! / 65535;
  return { format: 'r32float', data: out as unknown as Samples };
}
