// This client's renderer for `cog` layers, installed over @cngeo/maplibre's
// own under the `cog` kind — the same per-instance override that puts
// `cngMapRenderer` under `geojson` (see the comment at the top of renderer.ts).
//
// WHY AN OVERRIDE. @cngeo/maplibre 0.5.0's cog renderer hands deck.gl-raster's
// `COGLayer` a URL and lets it infer how to draw the file from the file's own
// TIFF tags. That is right for a display-ready COG — 8-bit true colour, or one
// band with a colour table — and wrong, silently, for anything deeper:
//
//   A uint16 band becomes an `r16unorm` texture, so the shader reads
//   DN / 65535. Sentinel-2 L2A surface reflectance sits around 1000–4000,
//   which is 1.5–6% of that range. The layer reports `ready`, every tile
//   loads, and the Namib desert draws BLACK.
//
// A display range has to come from somewhere, and a Cloud-Native Map document
// already carries it: the `cog` source's `rescale` is the STAC render
// extension's, per band. This renderer applies it, and measures a range off
// the file's smallest overview when the document declares none.
//
// The mechanism is @cngeo/maplibre's own unreleased one, ported: a `COGLayer`
// subclass that APPENDS `LinearRescale` to the pipeline deck.gl-raster
// inferred, rather than replacing it (the nodata test has to run first against
// the texture's own values, and the greyscale and colour-table expansions stay
// as the file asks for them). When this repo moves to a @cngeo/maplibre that
// ships it, this file collapses to the parameter plumbing.
//
// deck.gl's idiom is to describe layers again from state on every change; it
// diffs them by `id` and props. So `deckLayers()` builds a new layer object
// each time, with the SAME id and the SAME `source` string — a changed
// `source` would reopen the file.

import { CngError } from '@cngeo/spec';
import { decodePoolFor, registerKnownProjections, type LayerRenderer, type RendererContext } from '@cngeo/maplibre';

/** The percentiles an auto-measured stretch clips to. */
export const STRETCH_PERCENTILES = Object.freeze([2, 98]) as readonly [number, number];

/** Above this many bits a sample, the texture is not a normalized one and this renderer leaves the file alone. */
const MAX_STRETCH_BITS = 16;

/** At least this share of the sampled pixels must carry data for a measurement to mean anything. */
const MIN_VALID_FRACTION = 0.01;

/** What engine.ts puts in the LayerSpec's `source` for this renderer to read. */
export interface CogSpecSource {
  url: string;
  /** Band 1's declared display range, in the file's own digital numbers. */
  rescale?: [number, number];
  /** The declared no-data value, used when the file's own tags carry none. */
  nodata?: number;
  /** The palette the document asks for. Reported, not applied (see below). */
  colormapName?: string;
}

/**
 * A display range in the file's own digital numbers, as the fraction of a
 * `*unorm` texture's range the shader actually sees: an N-bit unsigned sample
 * reaches the fragment shader as `value / (2**N - 1)`.
 *
 * @returns null for a range or a bit depth this cannot express.
 */
export function normalizedRescale(range: readonly number[] | null | undefined, bits: number): [number, number] | null {
  if (!Array.isArray(range) || range.length !== 2) return null;
  const [min, max] = range as [number, number];
  if (![min, max].every((n) => typeof n === 'number' && Number.isFinite(n)) || !(max > min)) return null;
  if (!Number.isFinite(bits) || bits < 1 || bits > MAX_STRETCH_BITS) return null;
  const full = 2 ** bits - 1;
  return [min / full, max / full];
}

export interface DecodedArray {
  data: ArrayLike<number>;
  width?: number;
  height?: number;
  layout?: string;
}

/**
 * The display range of band 0 of one decoded tile: the `[low, high]`
 * percentiles of its values, with nodata left out.
 *
 * Band 0 only. The stretch this feeds (`LinearRescale`) is one pair of numbers
 * applied to r, g and b alike, so there is nothing a per-band answer could be
 * put into; for the single-band images this exists for, band 0 is the image.
 *
 * @returns null when there is too little data to say anything (all nodata, a
 *   flat tile, an array this cannot read).
 */
export function stretchFromArray(
  array: DecodedArray | undefined | null,
  options: { nodata?: number | null; samplesPerPixel?: number; low?: number; high?: number } = {},
): { range: [number, number]; valid: number; sampled: number } | null {
  const data = array?.data;
  const length = data?.length;
  if (!length) return null;
  const samples = Number.isFinite(options.samplesPerPixel) && (options.samplesPerPixel as number) > 0 ? Math.trunc(options.samplesPerPixel as number) : 1;
  // Band-separate: band 0 is the first width*height values, one after another.
  // Pixel-interleaved: every `samples`-th value from the start.
  const separate = array?.layout === 'band-separate';
  const stride = separate ? 1 : samples;
  const end = separate ? Math.min(length, (array?.width ?? 0) * (array?.height ?? 0) || length) : length;
  const nodata = typeof options.nodata === 'number' && Number.isFinite(options.nodata) ? options.nodata : null;
  const values: number[] = [];
  let sampled = 0;
  for (let i = 0; i < end; i += stride) {
    const v = (data as ArrayLike<number>)[i];
    sampled += 1;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (nodata !== null && v === nodata) continue;
    values.push(v);
  }
  if (!sampled || values.length < Math.max(16, sampled * MIN_VALID_FRACTION)) return null;
  values.sort((a, b) => a - b);
  const at = (p: number): number => values[Math.min(values.length - 1, Math.max(0, Math.round(((values.length - 1) * p) / 100)))] as number;
  const low = at(options.low ?? STRETCH_PERCENTILES[0]);
  const high = at(options.high ?? STRETCH_PERCENTILES[1]);
  if (!(high > low)) return null;
  return { range: [low, high], valid: values.length, sampled };
}

type DeckModules = Record<string, unknown>;

/** True when this deck module set can carry a stretch at all. */
export function cogSupportsStretch(deck: DeckModules | null | undefined): boolean {
  const gpuModules = deck?.['gpuModules'] as Record<string, unknown> | undefined;
  const COGLayer = deck?.['COGLayer'] as { prototype?: Record<string, unknown> } | undefined;
  return Boolean(gpuModules?.['LinearRescale']) && typeof COGLayer?.prototype?.['_renderTileCallback'] === 'function';
}

/**
 * `COGLayer` with one extra prop, `cngRescale`: a `[min, max]` pair in
 * normalized texture units clamped onto the colour after every stage
 * deck.gl-raster inferred for the file.
 *
 * `_renderTileCallback` is private to deck.gl-raster 0.10. If a later version
 * renames it, this returns the plain `COGLayer` and the file draws as it does
 * today (dark) — it does not throw. `cogSupportsStretch()` is the probe that
 * notices, so the renderer can say so on the layer instead.
 */
export function rescalingCogLayer(deck: DeckModules): unknown {
  const COGLayer = deck['COGLayer'] as (new (props: Record<string, unknown>) => unknown) & {
    prototype: Record<string, unknown>;
    defaultProps: Record<string, unknown>;
    layerName?: string;
  };
  if (!cogSupportsStretch(deck)) return COGLayer;
  const LinearRescale = (deck['gpuModules'] as Record<string, unknown>)['LinearRescale'];
  // `any` because COGLayer is an untyped runtime value from the vendored
  // bundle: there is no class type to extend against.
  const Base = COGLayer as unknown as { new (props: Record<string, unknown>): unknown; prototype: Record<string, unknown>; defaultProps: Record<string, unknown> };
  class CngRescaledCOGLayer extends (Base as unknown as { new (props: Record<string, unknown>): Record<string, unknown> }) {
    static layerName = 'CngRescaledCOGLayer';
    static defaultProps = { ...Base.defaultProps, cngRescale: { type: 'array', value: null, compare: true, optional: true } };

    _renderTileCallback(): unknown {
      const base = (super._renderTileCallback as () => unknown)();
      const rescale = (this['props'] as { cngRescale?: unknown }).cngRescale;
      if (typeof base !== 'function' || !Array.isArray(rescale) || rescale.length !== 2) return base;
      const [rescaleMin, rescaleMax] = rescale as [number, number];
      return (tile: unknown) => {
        const built = (base as (t: unknown) => { renderPipeline?: unknown[] } | undefined)(tile);
        const pipeline = built?.renderPipeline;
        if (!Array.isArray(pipeline)) return built;
        return { ...built, renderPipeline: [...pipeline, { module: LinearRescale, props: { rescaleMin, rescaleMax } }] };
      };
    }
  }
  return CngRescaledCOGLayer;
}

const round = (n: number): number => (Number.isInteger(n) ? n : Math.round(n * 100) / 100);

/** The renderer factory handed to LayerManager as `renderers.cog`. */
export function cogRenderer(ctx: RendererContext): LayerRenderer {
  const id = `cng-layer-${ctx.slug}`;
  const source = ctx.spec.source as unknown as CogSpecSource;
  const url = source.url;
  let Layer: (new (props: Record<string, unknown>) => object) | null = null;
  let pool: object | undefined;
  /** The stretch in normalized texture units, once it is known. */
  let rescale: [number, number] | null = null;
  /** The file is opened once; so is this. */
  let examined = false;
  let canStretch = false;

  /** Everything this draw is not drawing as the document asks, said once. */
  const notes: string[] = [];
  const colormapNote = source.colormapName
    ? `The “${source.colormapName}” colormap is approximated: the band is drawn in greyscale, which this client can apply on the GPU without a palette texture.`
    : null;
  function report(note?: string): void {
    if (note) notes.push(note);
    const all = [...notes, ...(colormapNote ? [colormapNote] : [])];
    if (all.length) ctx.note(all.join(' '));
  }

  /**
   * The file is open and its tags are readable: decide the display range.
   * Runs once, off `onSourceLoad`, and ends in `ctx.redraw()` when it has
   * something — the layer is already on the map by then, drawing dark.
   */
  async function examine(opened: { geotiff?: Record<string, unknown> } | undefined): Promise<void> {
    if (examined) return;
    examined = true;
    const geotiff = opened?.geotiff as { cachedPrimaryImageTags?: Record<string, unknown>; overviews?: unknown[] } | undefined;
    const tags = geotiff?.cachedPrimaryImageTags;
    // `bitsPerSample` is read off the TIFF as a TYPED array, not a plain one
    // (`Array.isArray` is false for a Uint16Array). Read it by index, and
    // accept whatever array-like it is.
    const bits = Number((tags?.['bitsPerSample'] as ArrayLike<number> | undefined)?.[0]);
    if (!Number.isFinite(bits) || bits <= 8) return; // 8-bit: deck.gl's inference is right
    if (bits > MAX_STRETCH_BITS) {
      report(`This image has ${bits}-bit samples, which this client cannot stretch; it may draw very dark.`);
      return;
    }
    if (!canStretch) {
      report(`This image has ${bits}-bit samples and needs a display range, which this build of deck.gl-raster cannot apply; it may draw very dark.`);
      return;
    }
    if (source.rescale) {
      const normalized = normalizedRescale(source.rescale, bits);
      if (normalized) {
        rescale = normalized;
        // Drawn exactly as the document asks: nothing to report but the
        // colormap, if one was asked for and could not be applied.
        report();
        ctx.redraw();
        return;
      }
    }
    try {
      const measured = await measure(geotiff, tags);
      if (!measured) {
        report(`This image has ${bits}-bit samples and declares no display range, and none could be measured from its overviews; it may draw very dark.`);
        return;
      }
      rescale = normalizedRescale(measured.range, bits);
      if (!rescale) return;
      report(
        `Shown at ${round(measured.range[0])}–${round(measured.range[1])} (${STRETCH_PERCENTILES[0]}nd–${STRETCH_PERCENTILES[1]}th percentile of ` +
          `${measured.valid.toLocaleString('en-US')} pixels of its smallest overview): ${bits}-bit pixels have no display range of their own, ` +
          `and this document declares none.`,
      );
      ctx.redraw();
    } catch (cause) {
      // Measuring is a best effort over the network. A failure leaves the
      // image as deck.gl drew it and says why; it is not a layer error.
      report(`The display range of this image could not be measured (${(cause as Error)?.message ?? String(cause)}); it may draw very dark.`);
    }
  }

  /** One tile of the file's smallest overview, as a display range. */
  async function measure(
    geotiff: { overviews?: unknown[] } | undefined,
    tags: Record<string, unknown> | undefined,
  ): Promise<{ range: [number, number]; valid: number; sampled: number } | null> {
    const overviews = Array.isArray(geotiff?.overviews) ? (geotiff?.overviews as { fetchTile?: unknown }[]) : [];
    // The coarsest level the file publishes: one small tile. A file with no
    // overviews is not probed at all — the only thing to read there is a
    // full-resolution tile, which says nothing about the rest of the image.
    const image = overviews[overviews.length - 1];
    if (!image || typeof image.fetchTile !== 'function') return null;
    const tile = (await (image.fetchTile as (x: number, y: number, options: Record<string, unknown>) => Promise<{ array?: DecodedArray }>)(0, 0, {
      boundless: false,
      ...(pool ? { pool } : {}),
    })) as { array?: DecodedArray } | undefined;
    const nodata = tags?.['nodata'];
    return stretchFromArray(tile?.array, {
      nodata: typeof nodata === 'number' ? nodata : (source.nodata ?? null),
      ...(typeof tags?.['samplesPerPixel'] === 'number' ? { samplesPerPixel: tags['samplesPerPixel'] as number } : {}),
    });
  }

  return {
    async add() {
      const deck = await ctx.deck();
      // Both before the first layer exists, because a layer opens its file as
      // soon as deck.gl has it: the CRS of a UTM scene must already resolve
      // locally (projections.js), and the pool must already be one this page
      // can run (decode-pool.js).
      registerKnownProjections(deck);
      pool = (await decodePoolFor(deck)) as object | undefined;
      canStretch = cogSupportsStretch(deck);
      Layer = rescalingCogLayer(deck) as new (props: Record<string, unknown>) => object;
      // A colormap the document asks for is never applied: deck.gl-raster's
      // `Colormap` module wants a 256-pixel palette sprite texture, which this
      // client has no source for. Said once, up front, rather than waiting for
      // the file's tags — it is true whatever they say.
      if (colormapNote) report();
    },
    remove() {
      /* nothing of its own on the map: the manager rebuilds the overlay's layer list */
    },
    setVisible() {},
    setOpacity() {},
    deckLayers(state, beforeId) {
      if (!Layer) return [];
      return [
        new Layer({
          id,
          source: url,
          visible: state.visible,
          opacity: state.opacity,
          beforeId,
          // The same object every time: one pool for the page, and no changed
          // prop for deck.gl to react to.
          ...(pool ? { pool } : {}),
          // null until the file has been looked at; a changed value is a
          // compared prop, so setting it redraws the tiles with the stretch.
          cngRescale: rescale,
          // The file is open and its tags are readable. deck.gl-raster calls
          // this once per opened source.
          onSourceLoad: (opened: { geotiff?: Record<string, unknown> } | undefined) => {
            void examine(opened);
          },
          // A tile that fails (a 403, a truncated file) should not take the
          // layer down or go unseen: say so on the layer.
          onTileError: (err: Error) => report(`Some of this image could not be loaded: ${err?.message ?? String(err)}`),
          // A file deck.gl cannot OPEN (a 404, not a GeoTIFF) or cannot DRAW
          // (a pixel type it has no default pipeline for) arrives here, some
          // time after the layer was handed over. Returning true tells deck.gl
          // the error is handled (it would otherwise only log it).
          onError: (err: Error) => {
            ctx.fail(
              new CngError(`"${ctx.spec.title}" could not be drawn: ${err?.message ?? String(err)}`, 'LAYER_LOAD_FAILED', {
                cause: err,
                context: { id: ctx.spec.id, kind: ctx.spec.kind, url },
              } as never),
            );
            return true;
          },
        }),
      ];
    },
  };
}
