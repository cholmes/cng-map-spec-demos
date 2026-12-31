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
