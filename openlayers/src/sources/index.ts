import type { Source } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';
import { SourceBuildError, statusOfError } from './common.js';
import { buildPmtilesSource } from './pmtiles.js';
import { buildTilejsonSource } from './tilejson.js';
import { buildXyzSource } from './xyz.js';
import { buildCogSource } from './cog.js';
import { buildGeojsonSource } from './geojson.js';
import { buildGeoparquetSource } from './geoparquet.js';
import { buildFlatgeobufSource } from './flatgeobuf.js';
import { buildOgcTilesSource } from './ogcTiles.js';
import { buildWmsSource } from './wms.js';
import { buildWmtsSource } from './wmts.js';

export type { SourceBuildContext, SourceBuildResult } from './common.js';
export { SourceBuildError, statusOfError } from './common.js';

/**
 * Hosts whose tile services this client prefers during delivery
 * selection. When a source offers a `tilejson` or `xyz` delivery
 * (canonical or alternate) on one of these hosts, exact hostname or any
 * subdomain, the client tries it first, ahead of every other delivery.
 * This is a client preference for known-fast tile services, not a spec
 * rule; the spec ranks deliveries by walk order alone. Override per
 * build via `SourceBuildContext.fastTileHosts`.
 */
export const FAST_TILE_HOSTS: readonly string[] = ['portolan-sdi.org'];

/** The candidate's hostname, if it is a tile delivery on a fast tile host. */
function fastTileHostname(candidate: Source, hosts: readonly string[]): string | undefined {
  if (candidate.type !== 'tilejson' && candidate.type !== 'xyz') return undefined;
  if (!candidate.href) return undefined;
  let hostname: string;
  try {
    hostname = new URL(candidate.href).hostname;
  } catch {
    return undefined;
  }
  return hosts.some((h) => hostname === h || hostname.endsWith(`.${h}`)) ? hostname : undefined;
}

/**
 * Reorder a delivery walk so the first fast-tile-host `tilejson`/`xyz`
 * candidate is tried first. The rest keep their order, so every later
 * candidate (the canonical included) still gets its turn if the preferred
 * one fails to build. Returns the reordered list and, when a reorder
 * happened, a short note naming what was preferred.
 */
export function orderFastTilesFirst(
  candidates: Source[],
  resolveCandidate: (s: Source) => Source,
  hosts: readonly string[] = FAST_TILE_HOSTS,
): { candidates: Source[]; note?: string } {
  const index = candidates.findIndex((c) => fastTileHostname(resolveCandidate(c), hosts) !== undefined);
  if (index <= 0) return { candidates };
  const fast = candidates[index];
  const hostname = fastTileHostname(resolveCandidate(fast), hosts);
  return {
    candidates: [fast, ...candidates.slice(0, index), ...candidates.slice(index + 1)],
    note: `preferred ${fast.type} delivery on ${hostname} (fast tile host) over canonical ${candidates[0].type}`,
  };
}

/**
 * Walk a source's `alternates` list: build the containing source first,
 * then each alternate in order, returning the first one that builds
 * successfully. This implements the spec's "Alternate deliveries" rule —
 * "clients walk the containing source first, then `alternates` in order,
 * and use the first delivery they support ... MUST render at most one
 * delivery per layer." OL natively speaks nearly every source type this
 * spec defines (pmtiles/tilejson/xyz/cog/geojson/geoparquet/flatgeobuf/
 * ogc-tiles/wms/wmts), so in practice this almost always succeeds on the
 * canonical source and never reaches an alternate — the fallback mainly
 * fires when the canonical delivery is unreachable at build time (a
 * fetch/network failure), which is a slightly broader reading of
 * "support" than the spec's literal type-support test, but the one that
 * actually helps a reader when e.g. a PMTiles archive on object storage
 * is down but an `xyz` fallback service is not.
 *
 * `href`s on alternates are resolved by the caller (same `baseUrl` as the
 * containing source) before this is called; we don't resolve them here
 * since callers already pre-resolve `source.href` before dispatch.
 */
export async function buildSourceLayerWithAlternates(
  source: Source,
  ctx: SourceBuildContext,
  resolveSourceHref: (s: Source) => Source,
): Promise<SourceBuildResult> {
  const canonical = source;
  const walk = orderFastTilesFirst([source, ...(source.alternates ?? [])], resolveSourceHref, ctx.fastTileHosts);
  const candidates = walk.candidates;
  const errors: string[] = [];
  const statuses: ('skipped' | 'failed')[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    try {
      const result = await buildSourceLayer(resolveSourceHref(candidate), ctx);
      // A fallback that *succeeds* is still worth surfacing: it's useful,
      // operator-visible information that the canonical source is down
      // (or unsupported) and a lower-preference delivery is standing in
      // for it, even though the map renders fine. Earlier failed
      // candidates never threw loudly anywhere else (most source builders
      // just throw, with no `warn()` call of their own before that), so
      // without this the only trace of the fallback having happened would
      // be a successful-looking map and these errors silently discarded.
      if (i > 0) {
        // When the fast-tile reorder put a preferred delivery first and it
        // failed, the walk can land back on the canonical source; say so
        // rather than mislabel it an alternate.
        const label = candidate === canonical ? `canonical ${candidate.type} delivery` : `alternate #${i} (${candidate.type})`;
        result.warnings = [
          `used ${label} after ${i} earlier candidate(s) failed: ${errors.join('; ')}`,
          ...result.warnings,
        ];
      } else if (walk.note) {
        // A fast tile delivery was chosen ahead of the canonical one. This
        // is a client preference, not a degradation; the note is
        // informational only.
        result.warnings = [walk.note, ...result.warnings];
      }
      return result;
    } catch (err) {
      errors.push(`${candidate.type}: ${(err as Error).message}`);
      statuses.push(statusOfError(err));
    }
  }
  // `skipped` only if *no* delivery was ever attempted ("a fact about the
  // client"); one reachable-but-broken delivery makes the whole thing
  // `failed` ("a fact about the server").
  throw new SourceBuildError(
    `no usable source or alternate (tried ${candidates.length}): ${errors.join('; ')}`,
    statuses.every((s) => s === 'skipped') ? 'skipped' : 'failed',
  );
}

/**
 * Build an OL layer for any non-`maplibre-style` source type. (A
 * `maplibre-style` source is handled separately in `basemap.ts`/`style.ts`
 * since it produces a `LayerGroup`, not a single layer, and has no
 * "data"/style-binding concept of its own.)
 *
 * Per the spec's "Unsupported source types" rule, an unknown/unimplemented
 * type throws; the caller is responsible for catching it, skipping the
 * layer, and surfacing the warning — it MUST NOT fail the whole map.
 */
export async function buildSourceLayer(source: Source, ctx: SourceBuildContext): Promise<SourceBuildResult> {
  switch (source.type) {
    case 'pmtiles':
      return buildPmtilesSource(source);
    case 'tilejson':
      return buildTilejsonSource(source, ctx);
    case 'xyz':
      return buildXyzSource(source, ctx);
    case 'cog':
      return await buildCogSource(source);
    case 'geojson':
      return buildGeojsonSource(source, ctx);
    case 'geoparquet':
      return buildGeoparquetSource(source, ctx);
    case 'flatgeobuf':
      return buildFlatgeobufSource(source, ctx);
    case 'ogc-tiles':
      return buildOgcTilesSource(source);
    case 'wms':
      return buildWmsSource(source, ctx);
    case 'wmts':
      return buildWmtsSource(source, ctx);
    case 'local':
      // A `local` source names data only the authoring machine holds; a
      // client opening the document reports the layer skipped with the
      // file's name as the reason, so the reader is told *which* file is
      // missing. Throwing here routes through the normal skip-with-warning
      // path in applyMapDocument.
      throw new SourceBuildError(
        `local source: the reader must supply the file "${source.name}" (not fetchable from the document)`,
        'skipped',
      );
    default:
      throw new SourceBuildError(`Unsupported source type: "${(source as { type: string }).type}"`, 'skipped');
  }
}
