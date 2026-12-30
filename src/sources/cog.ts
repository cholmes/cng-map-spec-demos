import WebGLTileLayer from 'ol/layer/WebGLTile.js';
import GeoTIFFSource from 'ol/source/GeoTIFF.js';
import type { CogSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';
import { warn } from './common.js';

/**
 * `cog` source -> `ol/source/GeoTIFF` under `ol/layer/WebGLTile`. This is
 * the track's headline case: OpenLayers is the only one of this spec's
 * client implementations that renders a COG client-side natively (no
 * tiling service, no proxy) — see the spec's "Rendering COGs" section.
 *
 * Fidelity against the STAC render-extension fields this source borrows:
 * - `bidx`        -> `sources[].bands` (1-based band selection). Honored.
 * - `rescale`      -> `sources[].min`/`max` per band (array form).
 *                     `rescale` is `[[min,max], ...]` per band; we map
 *                     index-for-index onto the *selected* bands (`bidx`),
 *                     matching the STAC render extension's pairing rule.
 *                     Honored.
 * - `nodata`       -> `sources[].nodata` (a single value applied to every
 *                     selected band — the source type only allows one
 *                     number, not STAC's per-band array). Honored for the
 *                     common single-number case.
 * - `resampling`   -> GeoTIFF source `interpolate` (bilinear vs nearest
 *                     only; OL has no cubic/lanczos). `"nearest"` maps to
 *                     `interpolate: false`; anything else to `true`.
 *                     Approximated.
 * - `colormap_name`, `colormap`, `color_formula`, `expression` -> **not
 *                     applied**. These need a WebGLTileLayer `style`
 *                     expression (OL's `["interpolate", ["linear"], ...,
 *                     color stops]`), which would require either shipping
 *                     a copy of each named colormap's stops or compiling
 *                     the GDAL `color_formula`/band-math `expression`
 *                     mini-languages into OL style expressions. Out of
 *                     scope here; a warning is surfaced per the spec's
 *                     "skip the layer and inform the user" rule — applied
 *                     at the field level since the rest of the layer still
 *                     renders. Not honored.
 *
 * `GeoTIFFSource`'s constructor is synchronous — it never touches the
 * network itself, instead kicking off `fromSource()`'s metadata fetch in
 * the background. Left alone, a broken COG `href` would build this layer
 * "successfully" (no OL layer and no caught error), only to reject an
 * unawaited internal promise moments later as an uncaught `AggregateError`
 * — invisible to `applyMapDocument`'s per-layer try/catch, so the layer
 * neither gets skipped-and-warned nor benefits from `alternates`. We force
 * eager validation (and surface a real error for both purposes) by
 * awaiting the source's own `getView()`, which resolves only once that
 * same metadata fetch has succeeded.
 *
 * Since `applyMapDocument` builds layers one at a time (see its own doc
 * comment), awaiting a slow host here blocks every later layer too, not
 * just this one — an unreachable-but-not-instantly-refused host (e.g. a
 * real domain with no listener on the subdomain, as opposed to an
 * RFC 2606 `.invalid` name) can take tens of seconds to time out at the
 * TCP/TLS level, which would otherwise stall the whole map that long. We
 * cap the wait at `GET_VIEW_TIMEOUT_MS` and treat a timeout the same as a
 * rejection, so a bad COG degrades to "skipped, with a warning" within a
 * bounded time instead of hanging the page.
 */
const GET_VIEW_TIMEOUT_MS = 8000;

export async function buildCogSource(source: CogSource): Promise<SourceBuildResult> {
  const warnings: string[] = [];
  const bands = source.bidx;

  let min: number | (number | undefined)[] | undefined;
  let max: number | (number | undefined)[] | undefined;
  if (source.rescale?.length) {
    if (source.rescale.length === 1) {
      [min, max] = source.rescale[0];
    } else {
      min = source.rescale.map((r) => r[0]);
      max = source.rescale.map((r) => r[1]);
    }
  }

  const geotiffSource = new GeoTIFFSource({
    sources: [
      {
        url: source.href,
        bands,
        nodata: source.nodata,
        min,
        max,
      },
    ],
    interpolate: source.resampling ? source.resampling !== 'nearest' : undefined,
  });

  if (source.colormap_name || source.colormap || source.color_formula || source.expression) {
    warn(
      warnings,
      `cog layer: colormap_name/colormap/color_formula/expression are not applied (OL WebGLTile style expressions for these are not implemented yet); rendering raw bands instead.`,
    );
  }

  try {
    await Promise.race([
      geotiffSource.getView(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`timed out after ${GET_VIEW_TIMEOUT_MS}ms`)), GET_VIEW_TIMEOUT_MS),
      ),
    ]);
  } catch (err) {
    // Note: timing out here doesn't cancel the underlying fetch — OL's own
    // promise keeps running and may still log an uncaught rejection later.
    // That's a cosmetic console warning, not a functional problem: this
    // layer has already been (correctly) skipped by the time it happens.
    throw new Error(`cog: could not read GeoTIFF metadata at ${source.href}: ${(err as Error).message}`);
  }

  const layer = new WebGLTileLayer({ source: geotiffSource });
  return { layer, isData: false, warnings };
}
