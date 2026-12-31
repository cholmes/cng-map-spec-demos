// A `cog` source's render parameters, read as the numbers a client needs.
//
// The spec's `cog` source carries the STAC render extension's Render Object:
// `rescale` is PER BAND (`[[min, max], ...]`), `nodata` may be a number or the
// string form a JSON document uses for ±inf/nan, and `colormap_name` names a
// palette a client may or may not be able to apply.
//
// A client that draws the file itself — reprojecting a COG on the GPU rather
// than asking a tiler for PNGs — needs them as plain numbers, and needs to
// know which of them it dropped. Reading them is spec work with no renderer in
// it, so it lives here and is tested here; applying them is the renderer's.

import type { CogSource } from './types.ts';

/**
 * The TIFF `SampleFormat` values a client has to tell apart to draw a file
 * itself. They decide what the fragment shader is handed: an unsigned sample
 * arrives NORMALIZED (`value / (2**N - 1)`), a floating-point one arrives as
 * itself.
 */
export const SAMPLE_FORMAT = Object.freeze({ uint: 1, int: 2, float: 3 });

/** The pixel description a client reads off the file's own tags. */
export interface CogSampleLayout {
  /** Band 1's `SampleFormat`. */
  sampleFormat?: number;
  /** Band 1's `BitsPerSample`. */
  bitsPerSample?: number;
  /** Bands per pixel. */
  samplesPerPixel?: number;
}

/**
 * Above this many bits an unsigned sample is no longer carried in a
 * `*unorm` texture, so there is no figure to divide a display range by.
 */
export const MAX_NORMALIZED_BITS = 16;

/**
 * The GPU texture format for ONE floating-point band, or undefined for pixels
 * outside that case.
 *
 * Single-band float is the shape that needs naming, because it is the one a
 * renderer has to build a pipeline for by hand: deck.gl-raster infers a
 * pipeline from a file's tags only for unsigned samples and throws for every
 * other `SampleFormat`, which takes a perfectly readable Float32 COG — the
 * usual shape of a population or index raster — down as a failed layer.
 *
 * Signed integers are deliberately absent: an `*sint` texture is read with an
 * integer sampler, not the `sampler2D` the greyscale and rescale stages use.
 */
export function cogFloatTextureFormat(layout: CogSampleLayout): 'r16float' | 'r32float' | undefined {
  if (layout.sampleFormat !== SAMPLE_FORMAT.float) return undefined;
  if (layout.samplesPerPixel !== undefined && layout.samplesPerPixel !== 1) return undefined;
  if (layout.bitsPerSample === 16) return 'r16float';
  if (layout.bitsPerSample === 32) return 'r32float';
  return undefined;
}

/**
 * A display range as the fragment shader sees it, from one in the file's own
 * digital numbers.
 *
 * An N-bit unsigned sample reaches the shader as `value / (2**N - 1)`, so the
 * range has to be divided by the same figure; a floating-point sample reaches
 * it unchanged, so the range is used as written. `rescale` means the same
 * thing in the document either way — this is only the conversion.
 *
 * @returns null for a range, or a pixel layout, this cannot express.
 */
export function shaderRescale(range: readonly number[] | null | undefined, layout: CogSampleLayout): [number, number] | null {
  if (!Array.isArray(range) || range.length !== 2) return null;
  const [min, max] = range as [number, number];
  if (![min, max].every((n) => typeof n === 'number' && Number.isFinite(n)) || !(max > min)) return null;
  if (layout.sampleFormat === SAMPLE_FORMAT.float) return [min, max];
  const bits = layout.bitsPerSample;
  if (!Number.isFinite(bits) || (bits as number) < 1 || (bits as number) > MAX_NORMALIZED_BITS) return null;
  const full = 2 ** (bits as number) - 1;
  return [min / full, max / full];
}

export interface CogRenderParams {
  /** Band 1's display range, flattened: `[min, max]` in the file's own digital numbers. */
  rescale?: [number, number];
  /** The no-data value, when it is a finite number (the string forms are not). */
  nodata?: number;
  /** The named palette the document asks for, whether or not a client can apply it. */
  colormapName?: string;
  /** Render parameters this reading does not carry, for a client to report. */
  dropped: string[];
}

/** Parameters a client that draws the file itself has no way to apply. */
const UNAPPLIED = ['bidx', 'colormap', 'color_formula', 'expression', 'resampling'] as const;

/**
 * One `cog` source's render parameters as numbers.
 *
 * `rescale` is taken from band 1 only: the stretch a single-band GPU pipeline
 * applies is one pair of numbers for r, g and b alike, so a per-band answer has
 * nowhere to go — and the single-band images this exists for have one band.
 */
export function cogRenderParams(source: CogSource): CogRenderParams {
  const params: CogRenderParams = { dropped: [] };

  const first = Array.isArray(source.rescale) ? source.rescale[0] : undefined;
  const pair = Array.isArray(first) ? first : undefined;
  if (pair?.length === 2 && pair.every((n) => typeof n === 'number' && Number.isFinite(n)) && (pair[1] as number) > (pair[0] as number)) {
    params.rescale = [pair[0] as number, pair[1] as number];
  } else if (source.rescale !== undefined) {
    params.dropped.push('rescale');
  }
  if (Array.isArray(source.rescale) && source.rescale.length > 1 && params.rescale) {
    params.dropped.push(`rescale[1..${source.rescale.length - 1}]`);
  }

  if (typeof source.nodata === 'number' && Number.isFinite(source.nodata)) params.nodata = source.nodata;
  else if (source.nodata !== undefined) params.dropped.push('nodata');

  if (typeof source.colormap_name === 'string' && source.colormap_name) params.colormapName = source.colormap_name;

  for (const key of UNAPPLIED) if ((source as Record<string, unknown>)[key] !== undefined) params.dropped.push(key);

  return params;
}
