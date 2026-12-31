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
// FLOATING-POINT FILES. deck.gl-raster goes further than drawing them dark: it
// refuses them. `inferRenderPipeline` reads the file's `SampleFormat` and
// handles the unsigned case only —
//
//   Inferring render pipeline for non-unsigned integers not yet supported.
//   Found SampleFormat: 3
//
// — which it throws while OPENING the source, so the layer never draws at all.
// SampleFormat 3 is IEEE float, and a Float32 band is the ordinary shape of a
// population count, an index or any other measured quantity: WorldPop's
// children-per-cell raster in the hurricane-melissa sample is one, and it went
// red where every other layer drew. The texture side of the library supports it
// perfectly well (`1:float:32` maps to `r32float` in its own format table); only
// the inference refuses. So this renderer builds that one pipeline itself —
// texture, nodata test, greyscale expansion — and hands it to the layer as its
// own `getTileData`/`renderTile`, which is the hook the library already has for
// a file it cannot infer. Everything unsigned still goes through the library's
// inference untouched.
//
// deck.gl's idiom is to describe layers again from state on every change; it
// diffs them by `id` and props. So `deckLayers()` builds a new layer object
// each time, with the SAME id and the SAME `source` string — a changed
// `source` would reopen the file.

import { cogFloatTextureFormat, colormapTable, MAX_NORMALIZED_BITS, SAMPLE_FORMAT, shaderRescale, type CogSampleLayout } from '@cng-map-remix/map-doc';
import { CngError } from '@cngeo/spec';
import { decodePoolFor, registerKnownProjections, type LayerRenderer, type RendererContext } from '@cngeo/maplibre';

/** The percentiles an auto-measured stretch clips to. */
export const STRETCH_PERCENTILES = Object.freeze([2, 98]) as readonly [number, number];

/** At least this share of the sampled pixels must carry data for a measurement to mean anything. */
const MIN_VALID_FRACTION = 0.01;

/** What engine.ts puts in the LayerSpec's `source` for this renderer to read. */
export interface CogSpecSource {
  url: string;
  /** Band 1's declared display range, in the file's own digital numbers. */
  rescale?: [number, number];
  /** The declared no-data value, used when the file's own tags carry none. */
  nodata?: number;
  /** The palette the document asks for: applied when it is a ramp this client carries, reported otherwise. */
  colormapName?: string;
}

/**
 * One opened file's pixel description, read off the TIFF tags.
 *
 * `bitsPerSample` and `sampleFormat` come back as TYPED arrays, not plain ones
 * (`Array.isArray` is false for a `Uint16Array`), so they are read by index
 * off whatever array-like they are.
 */
export function sampleLayout(tags: Record<string, unknown> | undefined): CogSampleLayout {
  const first = (key: string): number => Number((tags?.[key] as ArrayLike<number> | undefined)?.[0]);
  return {
    sampleFormat: first('sampleFormat'),
    bitsPerSample: first('bitsPerSample'),
    samplesPerPixel: Number(tags?.['samplesPerPixel']),
  };
}

export interface DecodedArray {
  /** Pixel-interleaved: every band of a pixel, one pixel after another. */
  data?: ArrayLike<number>;
  /** Band-separate: one array a band (LERC, and any decoder that keeps bands apart). */
  bands?: ArrayLike<number>[];
  width?: number;
  height?: number;
  layout?: string;
  /** The tile's own validity mask, when the file carries one. */
  mask?: ArrayLike<number> | null;
}

/**
 * Band 0's samples. `band-separate` keeps each band in its own array, so band 0
 * is `bands[0]`; `pixel-interleaved` keeps them in one, where band 0 is every
 * `samplesPerPixel`-th value.
 */
export function bandZero(array: DecodedArray | undefined | null): ArrayLike<number> | undefined {
  if (!array) return undefined;
  if (array.layout === 'band-separate') return array.bands?.[0] ?? array.data;
  return array.data;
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
  const data = bandZero(array);
  const length = data?.length;
  if (!length) return null;
  const samples = Number.isFinite(options.samplesPerPixel) && (options.samplesPerPixel as number) > 0 ? Math.trunc(options.samplesPerPixel as number) : 1;
  // Band-separate: `bandZero` already narrowed it to band 0's own array.
  // Pixel-interleaved: band 0 is every `samples`-th value from the start.
  const separate = array?.layout === 'band-separate';
  const stride = separate ? 1 : samples;
  const end = length;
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
 * True when this deck module set can apply a palette: its `Colormap` shader
 * stage samples a 256×1 texture by the (rescaled) grey value, and
 * `createColormapTexture` builds that texture from a plain RGBA table.
 */
export function cogSupportsColormap(deck: DeckModules | null | undefined): boolean {
  const gpuModules = deck?.['gpuModules'] as Record<string, unknown> | undefined;
  const COGLayer = deck?.['COGLayer'] as { prototype?: Record<string, unknown> } | undefined;
  return Boolean(gpuModules?.['Colormap']) && typeof gpuModules?.['createColormapTexture'] === 'function' && typeof COGLayer?.prototype?.['_renderTileCallback'] === 'function';
}

/** The gpu modules the hand-built float pipeline needs, or null without them. */
function floatModules(deck: DeckModules): { createTexture: unknown; filterNoData?: unknown; mask?: unknown; blackIsZero: unknown; whiteIsZero?: unknown } | null {
  const gpu = deck['gpuModules'] as Record<string, unknown> | undefined;
  const createTexture = gpu?.['CreateTexture'];
  const blackIsZero = gpu?.['BlackIsZero'];
  if (!createTexture || !blackIsZero) return null;
  return {
    createTexture,
    blackIsZero,
    ...(gpu?.['FilterNoDataVal'] ? { filterNoData: gpu['FilterNoDataVal'] } : {}),
    ...(gpu?.['MaskTexture'] ? { mask: gpu['MaskTexture'] } : {}),
    ...(gpu?.['WhiteIsZero'] ? { whiteIsZero: gpu['WhiteIsZero'] } : {}),
  };
}

interface Device {
  createTexture: (options: Record<string, unknown>) => unknown;
  features?: { has?: (name: string) => boolean };
  isTextureFormatFilterable?: (format: string) => boolean;
}

interface FetchableImage {
  fetchTile: (x: number, y: number, options: Record<string, unknown>) => Promise<{ array?: DecodedArray }>;
}

/** What `_sourceState` hands back: the layer's own tile reader and pipeline. */
interface SourcePipeline {
  defaultGetTileData: (image: FetchableImage, context: { device: Device; x: number; y: number; signal?: unknown; pool?: unknown }) => Promise<unknown>;
  defaultRenderTile: (tile: { texture?: unknown; mask?: unknown }) => { renderPipeline: unknown[] };
  destroyDefaultPipeline: undefined;
}

/**
 * The pipeline deck.gl-raster would have inferred for ONE FLOAT BAND, had its
 * inference covered anything but unsigned samples: sample the texture, discard
 * nodata, apply the file's own mask, expand the one band to grey. The stretch
 * is NOT in here — `_renderTileCallback` appends `LinearRescale` to whatever
 * pipeline it is given, and a float band needs it exactly as much as a deep
 * unsigned one does.
 *
 * NEAREST sampling whenever a nodata value is in play. A linear filter blends
 * nodata into its neighbours, and a float nodata is a sentinel like -99999
 * rather than a number near the data: one blended pixel at the edge of the
 * valid area lands tens of thousands of units away from everything around it.
 * (The library's unsigned path can afford linear there, because it normalizes
 * nodata into the same 0–1 range as the data.)
 *
 * @returns null for a file this does not cover, so the caller rethrows the
 *   library's own error and the layer fails over to an alternate delivery.
 */
export function floatSourcePipeline(deck: DeckModules, tags: Record<string, unknown> | undefined, device: Device, declaredNodata?: number | null): SourcePipeline | null {
  const modules = floatModules(deck);
  if (!modules) return null;
  const format = cogFloatTextureFormat(sampleLayout(tags));
  if (!format) return null;

  const tagged = tags?.['nodata'];
  const nodata = typeof tagged === 'number' && Number.isFinite(tagged) ? tagged : typeof declaredNodata === 'number' && Number.isFinite(declaredNodata) ? declaredNodata : null;
  const filterable = format === 'r32float' ? Boolean(device.features?.has?.('float32-filterable')) : Boolean(device.isTextureFormatFilterable?.(format));
  const nearest = { magFilter: 'nearest', minFilter: 'nearest' };
  const sampler = nodata === null && filterable ? { magFilter: 'linear', minFilter: 'linear' } : nearest;
  // MinIsWhite (0) is the one photometric that inverts a greyscale band.
  const grey = Number(tags?.['photometric']) === 0 && modules.whiteIsZero ? modules.whiteIsZero : modules.blackIsZero;

  return {
    defaultGetTileData: async (image, { device: tileDevice, x, y, signal, pool }) => {
      const { array } = await image.fetchTile(x, y, { boundless: false, ...(pool ? { pool } : {}), ...(signal ? { signal } : {}) });
      const data = bandZero(array);
      if (!data) throw new Error('The decoder returned a tile with no samples.');
      const width = array?.width ?? 0;
      const height = array?.height ?? 0;
      const texture = tileDevice.createTexture({ data, format, width, height, sampler });
      let byteLength = (data as { byteLength?: number }).byteLength ?? 0;
      let mask: unknown;
      if (array?.mask) {
        mask = tileDevice.createTexture({ data: array.mask, format: 'r8unorm', width, height, sampler: nearest });
        byteLength += (array.mask as { byteLength?: number }).byteLength ?? 0;
      }
      return { texture, mask, byteLength, width, height };
    },
    defaultRenderTile: (tile) => ({
      renderPipeline: [
        { module: modules.createTexture, props: { textureName: tile.texture } },
        ...(nodata !== null && modules.filterNoData ? [{ module: modules.filterNoData, props: { value: nodata } }] : []),
        ...(tile.mask && modules.mask ? [{ module: modules.mask, props: { maskTexture: tile.mask } }] : []),
        { module: grey },
      ],
    }),
    destroyDefaultPipeline: undefined,
  };
}

/**
 * `COGLayer` with three extra props: `cngRescale`, a `[min, max]` pair clamped
 * onto the colour after every stage deck.gl-raster inferred for the file,
 * `cngColormap`, a 256-entry RGBA table applied as a palette after the
 * stretch, and `cngNodata`, the document's own no-data value for a file whose
 * tags carry none.
 *
 * It also catches the one thing the library refuses outright — a file whose
 * samples are not unsigned — and substitutes the float pipeline above.
 *
 * `_renderTileCallback` and `_sourceState` are private to deck.gl-raster 0.10.
 * If a later version renames `_renderTileCallback`, this returns the plain
 * `COGLayer` and the file draws as it does today (dark) — it does not throw.
 * `cogSupportsStretch()` is the probe that notices, so the renderer can say so
 * on the layer instead.
 */
export function rescalingCogLayer(deck: DeckModules): unknown {
  const COGLayer = deck['COGLayer'] as (new (props: Record<string, unknown>) => unknown) & {
    prototype: Record<string, unknown>;
    defaultProps: Record<string, unknown>;
    layerName?: string;
  };
  if (!cogSupportsStretch(deck)) return COGLayer;
  const gpu = deck['gpuModules'] as Record<string, unknown>;
  const LinearRescale = gpu['LinearRescale'];
  const Colormap = gpu['Colormap'];
  const createColormapTexture = gpu['createColormapTexture'] as ((device: Device, image: { width: number; height: number; data: Uint8Array }) => unknown) | undefined;
  // `any` because COGLayer is an untyped runtime value from the vendored
  // bundle: there is no class type to extend against.
  const Base = COGLayer as unknown as { new (props: Record<string, unknown>): unknown; prototype: Record<string, unknown>; defaultProps: Record<string, unknown> };
  class CngRescaledCOGLayer extends (Base as unknown as { new (props: Record<string, unknown>): Record<string, unknown> }) {
    static layerName = 'CngRescaledCOGLayer';
    static defaultProps = {
      ...Base.defaultProps,
      cngRescale: { type: 'array', value: null, compare: true, optional: true },
      // The same Uint8Array object across redescriptions, so reference
      // comparison only changes it once: null until the file's tags say the
      // palette applies (one band, no colour table of the file's own).
      cngColormap: { type: 'object', value: null, compare: true, optional: true },
      cngNodata: { type: 'number', value: null, optional: true },
    };

    /**
     * The palette as a texture, built once from the `cngColormap` table and
     * kept in `state` (deck.gl carries `state` across prop updates, and
     * `finalizeState` is where it ends). deck.gl-raster's own sprite is 107
     * ramps deep and indexed by a uniform; one layer needs one ramp, so this
     * is a depth-1 slice of the same shape.
     */
    _cngColormapTexture(table: Uint8Array): unknown {
      const state = this['state'] as Record<string, unknown>;
      if (!state['cngColormapTexture']) {
        const device = (this['context'] as { device?: Device } | undefined)?.device;
        if (!device || !createColormapTexture) return null;
        state['cngColormapTexture'] = createColormapTexture(device, { width: 256, height: 1, data: table });
      }
      return state['cngColormapTexture'];
    }

    finalizeState(context: unknown): void {
      (super.finalizeState as (c: unknown) => void)(context);
      const texture = (this['state'] as Record<string, unknown> | undefined)?.['cngColormapTexture'] as { destroy?: () => void } | undefined;
      texture?.destroy?.();
    }

    /**
     * The library reads the opened file's tags here and throws for any
     * `SampleFormat` but unsigned. Its own bookkeeping (destroying the previous
     * pipeline) has already run by then, so a float file can simply be given a
     * pipeline of its own; anything else rethrows and the layer fails as before
     * — which is what hands it on to the next delivery.
     */
    _sourceState(source: { geotiff?: { cachedPrimaryImageTags?: Record<string, unknown> } }): unknown {
      try {
        return (super._sourceState as (s: unknown) => unknown)(source);
      } catch (cause) {
        const device = (this['context'] as { device?: Device } | undefined)?.device;
        if (!device) throw cause;
        const own = floatSourcePipeline(deck, source?.geotiff?.cachedPrimaryImageTags, device, (this['props'] as { cngNodata?: number | null }).cngNodata);
        if (!own) throw cause;
        return own;
      }
    }

    _renderTileCallback(): unknown {
      const base = (super._renderTileCallback as () => unknown)();
      const props = this['props'] as { cngRescale?: unknown; cngColormap?: unknown };
      const rescale = Array.isArray(props.cngRescale) && props.cngRescale.length === 2 ? (props.cngRescale as [number, number]) : null;
      const table = Colormap && props.cngColormap instanceof Uint8Array && props.cngColormap.length === 1024 ? props.cngColormap : null;
      if (typeof base !== 'function' || (!rescale && !table)) return base;
      return (tile: unknown) => {
        const built = (base as (t: unknown) => { renderPipeline?: unknown[] } | undefined)(tile);
        const pipeline = built?.renderPipeline;
        if (!Array.isArray(pipeline)) return built;
        const appended = [...pipeline];
        if (rescale) appended.push({ module: LinearRescale, props: { rescaleMin: rescale[0], rescaleMax: rescale[1] } });
        // After the stretch: the palette is indexed by the DISPLAY value, the
        // same 0–1 a tiler hands its colormap after applying `rescale`.
        const colormapTexture = table ? this._cngColormapTexture(table) : null;
        if (colormapTexture) appended.push({ module: Colormap, props: { colormapTexture, colormapIndex: 0, reversed: false } });
        return { ...built, renderPipeline: appended };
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
  /** The stretch as the shader sees it (normalized for unsigned, raw for float), once it is known. */
  let rescale: [number, number] | null = null;
  /** The file is opened once; so is this. */
  let examined = false;
  let canStretch = false;
  let canColormap = false;
  /** The ramp as a 256-entry RGBA table, when the document names one this client carries. */
  const colormapLut = source.colormapName ? colormapTable(source.colormapName) : null;
  /** The table the layer actually draws with, set once the file's tags say the palette applies. */
  let colormap: Uint8Array | null = null;

  /** Everything this draw is not drawing as the document asks, said once. */
  const notes: string[] = [];
  let colormapNote: string | null = null;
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
    const layout = sampleLayout(tags);
    const bits = layout.bitsPerSample as number;
    // A float band is drawn by the pipeline this file builds itself, and that
    // pipeline has nothing but the stretch to turn measured values into colour:
    // its bit depth never decides anything, and 8-bit float is not a thing.
    const float = layout.sampleFormat === SAMPLE_FORMAT.float;
    const samples = float ? 'floating-point' : `${bits}-bit`;
    // The palette decision needed the tags: a colormap maps ONE band, and a
    // file with a colour table of its own (photometric Palette) is already
    // drawn with it by deck.gl-raster's own `Colormap` stage.
    if (colormapLut && canColormap) {
      const perPixel = layout.samplesPerPixel;
      const single = !Number.isFinite(perPixel) || perPixel === 1;
      const palette = Number(tags?.['photometric']) === 3;
      if (single && !palette) {
        colormap = colormapLut;
        ctx.redraw();
      } else {
        colormapNote = `The “${source.colormapName}” colormap is not applied: it maps a single band, and this file ${palette ? 'carries a colour table of its own' : `has ${perPixel} bands`}.`;
      }
    }
    if (!float) {
      if (!Number.isFinite(bits) || bits <= 8) {
        report(); // 8-bit: deck.gl's inference is right; only the palette decision may need saying
        return;
      }
      if (bits > MAX_NORMALIZED_BITS) {
        report(`This image has ${samples} samples, which this client cannot stretch; it may draw very dark.`);
        return;
      }
    }
    if (!canStretch) {
      report(`This image has ${samples} samples and needs a display range, which this build of deck.gl-raster cannot apply; it may draw very dark.`);
      return;
    }
    if (source.rescale) {
      const normalized = shaderRescale(source.rescale, layout);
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
        report(`This image has ${samples} samples and declares no display range, and none could be measured from its overviews; it may draw very dark.`);
        return;
      }
      rescale = shaderRescale(measured.range, layout);
      if (!rescale) return;
      report(
        `Shown at ${round(measured.range[0])}–${round(measured.range[1])} (${STRETCH_PERCENTILES[0]}nd–${STRETCH_PERCENTILES[1]}th percentile of ` +
          `${measured.valid.toLocaleString('en-US')} pixels of its smallest overview): ${samples} pixels have no display range of their own, ` +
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
      canColormap = cogSupportsColormap(deck);
      Layer = rescalingCogLayer(deck) as new (props: Record<string, unknown>) => object;
      // A ramp this client does not carry, or a deck build without the
      // `Colormap` stage, is approximated as greyscale. Said once, up front,
      // rather than waiting for the file's tags — it is true whatever they
      // say. A ramp this client DOES carry waits for the tags: it applies to
      // one band, and only the file says how many it has.
      if (source.colormapName && (!colormapLut || !canColormap)) {
        colormapNote = `The “${source.colormapName}” colormap is approximated: ${
          colormapLut ? 'this build of deck.gl-raster cannot apply a palette' : 'this client does not carry that ramp'
        }, so the band is drawn in greyscale.`;
        report();
      }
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
          // null until the tags confirm the palette applies (one band).
          cngColormap: colormap,
          // Only read when the file's own tags carry no nodata, and only by the
          // float pipeline — the library reads the tag itself for everything else.
          cngNodata: source.nodata ?? null,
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
