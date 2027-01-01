/**
 * Source dispatch: step 2a of the rendering algorithm.
 *
 * "a client that does not support a source type SHOULD skip the layer and
 * inform the user, and MUST NOT fail the whole map" — so every path here
 * returns a result rather than throwing, and records why.
 */

import type { Bbox, Diagnostic, MapLayer, Source } from '../types.js';
import { loadFlatGeobuf, loadGeoJson, loadGeoParquet, type FeatureSet } from './features.js';
import { openCog, type CogTileSource } from './cog.js';
import { cogGpuEnabled, openCogGpu, type CogGpuSource } from './cog-gpu.js';
import {
  openOgcTiles,
  openPmtiles,
  openTileJson,
  openWms,
  openWmts,
  openXyz,
  type TiledSource
} from './tiles.js';
import { chooseDelivery, supportability, type ChooseDeliveryOptions } from './alternates.js';

export type ResolvedSource = (
  | { kind: 'features'; data: FeatureSet }
  | CogTileSource
  | CogGpuSource
  | TiledSource
) & {
  /**
   * The delivery actually used. Differs from `layer.source` when an
   * `alternates` entry was taken, and everything downstream — style binding,
   * `source_layers`, `data_type` — must key on this, not on the canonical
   * source the catalog links point at.
   */
  delivery?: Source;
};

export type { TiledSource, FeatureSet, CogTileSource, CogGpuSource };
export { selectFeatures } from './features.js';
export { COG_PARAMETERS, tileBoundsWgs84 } from './cog.js';
export { COG_GPU_PARAMETERS, cogGpuEnabled, setCogGpuEnabled } from './cog-gpu.js';
export {
  chooseDelivery,
  supportability,
  FAST_TILE_HOSTS,
  type ChooseDeliveryOptions
} from './alternates.js';

/** Source types that deliver rendered imagery, where `style` MUST NOT appear. */
export const IMAGERY_TYPES = new Set(['cog', 'wms', 'wmts', 'maplibre-style']);

export function deliversData(source: Source): boolean {
  if (IMAGERY_TYPES.has(source.type)) return false;
  const dt = (source as { data_type?: string }).data_type;
  if (source.type === 'pmtiles' || source.type === 'tilejson' || source.type === 'ogc-tiles') {
    return dt !== 'raster';
  }
  if (source.type === 'xyz') {
    return (source as { format?: string }).format === 'mvt';
  }
  return true;
}

/** The types `data_type` is REQUIRED on. */
export const DATA_TYPE_REQUIRED = new Set(['pmtiles', 'tilejson', 'ogc-tiles']);

/**
 * `data_type` is REQUIRED on `pmtiles`, `tilejson` and `ogc-tiles` — "without
 * it a client cannot know whether a `style` applies, and a wrong guess draws
 * nothing at all" — and on `alternates` of those types for the same reason.
 * A missing one is the document's error, not the reader's, so it is named
 * rather than guessed around silently: this client then falls back to the
 * archive's or document's own header, which wins in any case.
 */
export function reportMissingDataType(source: Source, scope: string, diagnostics: Diagnostic[]): void {
  if (!DATA_TYPE_REQUIRED.has(source.type)) return;
  if ((source as { data_type?: string }).data_type) return;
  diagnostics.push({
    scope,
    kind: 'approximated',
    construct: 'data_type',
    message:
      `the \`${source.type}\` source omits \`data_type\`, which is REQUIRED on this type. ` +
      "This client falls back to the archive's or document's own header, which is authoritative " +
      'anyway — but that is the fetch `data_type` exists to avoid, and where no header says, ' +
      'the guess decides whether the layer draws at all.'
  });
}

/**
 * `source_layers` is the binding restriction, taken from the delivery rather
 * than from the bytes.
 *
 * "`source_layers`, when present, is **authoritative**: a client MUST restrict
 * binding to it without fetching anything, which is the whole reason to
 * publish it." So it replaces whatever layer list an opener learned from an
 * archive's metadata: the document's word beats the header's, and a client
 * that has no metadata to read (an `xyz` or `ogc-tiles` vector tileset) gets
 * the same restriction as one that does.
 */
function restrictBinding(resolved: ResolvedSource, source: Source): ResolvedSource {
  if (resolved.kind !== 'vector-tiles') return resolved;
  const restrict = (source as { source_layers?: string[] }).source_layers;
  if (!restrict || restrict.length === 0) return resolved;
  return { ...resolved, availableLayers: restrict };
}

export async function resolveSource(
  layer: MapLayer,
  diagnostics: Diagnostic[],
  fetcher: (u: string) => Promise<Response> = fetch,
  deliveryOptions: ChooseDeliveryOptions = {}
): Promise<ResolvedSource> {
  const scope = layer.id;
  const bbox = layer.bbox;

  if (layer.style && !deliversData(layer.source)) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'style',
      message:
        `the layer has a \`style\` but its \`${layer.source.type}\` source delivers rendered ` +
        'imagery. The spec says style MUST NOT be given here; it is ignored.'
    });
  }

  reportMissingDataType(layer.source, scope, diagnostics);
  for (const alt of layer.source.alternates ?? []) reportMissingDataType(alt, scope, diagnostics);

  const chosen = chooseDelivery(layer.source, scope, diagnostics, deliveryOptions);
  if (!chosen) {
    if (layer.source.type === 'local') {
      const name = (layer.source as { name?: string }).name;
      diagnostics.push({
        scope,
        kind: 'skipped',
        construct: 'local',
        message:
          `layer skipped: its data is the local file "${name ?? '(unnamed)'}" the reader must ` +
          'supply. A `local` source is valid in a working document and non-conforming in a ' +
          'published one; this client has no way to receive the file.'
      });
      return { kind: 'unsupported', reason: `local file "${name ?? '(unnamed)'}"`, delivery: layer.source };
    }
    return { kind: 'unsupported', reason: 'no supported delivery', delivery: layer.source };
  }

  /*
   * Supportability is a static guess: a `cog` scores 1 because we cannot know
   * its CRS, and an `ogc-tiles` tileset may turn out to use a matrix set we
   * cannot index. So when the chosen delivery fails we fall through to the
   * next supported one rather than dropping the layer — which is the only way
   * to honour "the first delivery they support" for types whose support
   * depends on bytes the document does not describe.
   */
  const ordered: Source[] = [chosen.source];
  for (const alt of layer.source.alternates ?? []) {
    const candidate = { ...alt, alternates: undefined } as Source;
    if (candidate !== chosen.source && supportability(candidate) > 0) ordered.push(candidate);
  }
  if (chosen.index !== -1 && supportability(layer.source) > 0) ordered.push(layer.source);

  let lastReason = 'no supported delivery';
  let lastStatus: 'skipped' | 'failed' = 'skipped';
  let lastType = chosen.source.type;
  for (let i = 0; i < ordered.length; i++) {
    const source = ordered[i]!;
    const result = await openOne(source, scope, diagnostics, fetcher, bbox);
    if (result.kind !== 'unsupported') return { ...restrictBinding(result, source), delivery: source };
    lastReason = result.reason;
    lastStatus = result.status ?? 'skipped';
    lastType = source.type;
    if (i + 1 < ordered.length) {
      diagnostics.push({
        scope,
        kind: 'approximated',
        construct: 'alternates',
        message:
          `the \`${source.type}\` delivery could not be opened (${result.reason}); ` +
          `falling back to \`${ordered[i + 1]!.type}\`.`
      });
    }
  }
  /*
   * Nothing opened. The terminal status is the spec's distinction: "`skipped`
   * and `failed` are separate because one is a fact about the client and the
   * other a fact about the server." Reported here rather than left to the
   * paths above, several of which returned unsupported without a word — a
   * layer that vanishes with no diagnostic is the one thing a conforming
   * consumer may not do.
   */
  diagnostics.push({
    scope,
    kind: lastStatus,
    construct: lastType,
    message:
      lastStatus === 'failed'
        ? `the layer did not load: ${lastReason}.`
        : `the layer was not drawn and not attempted: ${lastReason}.`
  });
  return { kind: 'unsupported', reason: lastReason, status: lastStatus, delivery: chosen.source };
}

async function openOne(
  source: Source,
  scope: string,
  diagnostics: Diagnostic[],
  fetcher: (u: string) => Promise<Response>,
  bbox?: Bbox
): Promise<ResolvedSource> {
  try {
    switch (source.type) {
      case 'geojson':
        return { kind: 'features', data: await loadGeoJson(source, scope, fetcher) };
      case 'flatgeobuf':
        return { kind: 'features', data: await loadFlatGeobuf(source, scope, bbox) };
      case 'geoparquet':
        return { kind: 'features', data: await loadGeoParquet(source, scope) };
      case 'pmtiles':
        return await openPmtiles(source as never, scope, diagnostics);
      case 'xyz':
        return openXyz(source as never, scope, diagnostics);
      case 'tilejson':
        return await openTileJson(source as never, scope, diagnostics, fetcher);
      case 'ogc-tiles':
        return await openOgcTiles(source as never, scope, diagnostics, fetcher);
      case 'wms':
        return openWms(source as never, scope, diagnostics);
      case 'wmts':
        return openWmts(source as never, scope, diagnostics);
      case 'cog': {
        /* The GPU chain is the default; `openCogGpu` returns null — with a
         * diagnostic naming the fallback — for everything it cannot draw
         * exactly, and `openCog` is then the reference implementation. */
        if (cogGpuEnabled()) {
          const gpu = await openCogGpu(source, scope, diagnostics);
          if (gpu) return gpu;
        }
        return await openCog(source, scope, diagnostics);
      }
      case 'maplibre-style':
        diagnostics.push({
          scope,
          kind: 'skipped',
          construct: 'maplibre-style overlay',
          message:
            'a complete MapLibre style as an *overlay* cannot be drawn by deck.gl: it carries ' +
            'its own sources and its own glyph and sprite stack. The spec allows the type on any ' +
            'layer, not only the basemap, which this architecture cannot honour.'
        });
        return {
          kind: 'unsupported',
          reason: 'maplibre-style is basemap-only here',
          status: 'skipped'
        };
      default:
        diagnostics.push({
          scope,
          kind: 'skipped',
          construct: (source as Source).type,
          message: `unknown source type '${(source as Source).type}'; layer skipped`
        });
        return { kind: 'unsupported', reason: 'unknown source type', status: 'skipped' };
    }
  } catch (err) {
    /*
     * Anything thrown from a load is `failed`, never `skipped`: the type was
     * supported and attempted, and the thing that went wrong is a 404, a CORS
     * refusal or a corrupt archive — "a fact about the server". The statuses
     * above, chosen before any byte is fetched, are the facts about this
     * client.
     */
    const message = err instanceof Error ? err.message : String(err);
    diagnostics.push({
      scope,
      kind: 'failed',
      construct: source.type,
      message: `failed to load: ${message}`
    });
    return { kind: 'unsupported', reason: message, status: 'failed' };
  }
}
