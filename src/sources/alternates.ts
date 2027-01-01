/**
 * Alternate deliveries: picking which of a source's deliveries to render.
 *
 * The rule is "clients walk the containing source first, then `alternates`
 * in order, and use the first delivery they support; a client MAY instead
 * pick a later supported entry that serves it better". This implementation
 * takes that licence, because deck.gl's costs are lopsided: a whole-file
 * GeoParquet or FlatGeobuf read happens on the main thread and blocks until
 * complete, while a tiled delivery streams. So a tiled alternate beats a
 * whole-file canonical source, and the choice is reported.
 */

import type { Diagnostic, Source, SourcePurpose } from '../types.js';

/** What a `purpose` tells a reader about the delivery they are looking at. */
const PURPOSE_MEANING: Record<SourcePurpose, string> = {
  primary: 'It is the canonical delivery.',
  faster: 'It is the same content from somewhere cheaper or closer.',
  fallback: 'It exists for environments that cannot read the ones before it.',
  'lower-fidelity':
    'It carries less of the data — coarser tiles, dropped attributes or decimated geometry.',
  rendered: 'It is a *rendering* of the data rather than the data.'
};

/**
 * Hosts whose tile services this client prefers over any other delivery.
 * A client-level preference, not a spec rule: the Portolan registry serves
 * fast tiles, so a `tilejson` or `xyz` delivery on one of these hosts (or a
 * subdomain of one) wins over every other renderable delivery, canonical
 * included. Override per call via `ChooseDeliveryOptions.fastTileHosts`.
 */
export const FAST_TILE_HOSTS = ['portolan-sdi.org'];

export interface ChooseDeliveryOptions {
  /** Hosts treated as fast tile hosts. Default `FAST_TILE_HOSTS`. */
  fastTileHosts?: string[];
}

/** True when the delivery is a tile service on a fast tile host. */
function isFastTileDelivery(source: Source, hosts: string[]): boolean {
  if (source.type !== 'tilejson' && source.type !== 'xyz') return false;
  const href = (source as { href?: string }).href;
  if (!href) return false;
  let host: string;
  try {
    host = new URL(href).hostname;
  } catch {
    return false;
  }
  return hosts.some((h) => host === h || host.endsWith(`.${h}`));
}

/** How well this renderer handles a delivery. Higher is better; 0 is unsupported. */
export type Supportability = 0 | 1 | 2 | 3;

export interface DeliveryChoice {
  source: Source;
  /** -1 for the containing source, else the index in `alternates`. */
  index: number;
}

/**
 * Score a delivery for *this* renderer.
 *
 *   3 — tiled, streams, cheap at any data size
 *   2 — whole-file read, correct but unbounded cost
 *   1 — supported with caveats (synthesised requests, CRS limits)
 *   0 — not supported at all
 */
export function supportability(source: Source): Supportability {
  switch (source.type) {
    case 'pmtiles':
    case 'tilejson':
      return 3;
    case 'xyz':
      return 3;
    case 'ogc-tiles':
      // Only WebMercatorQuad works, and we cannot tell without a fetch.
      return (source as { tile_matrix_set?: string }).tile_matrix_set &&
        (source as { tile_matrix_set?: string }).tile_matrix_set !== 'WebMercatorQuad'
        ? 0
        : 2;
    case 'geojson':
      return 2;
    case 'flatgeobuf':
    case 'geoparquet':
      return 2;
    case 'cog':
      // Readable, but only for COGs already in EPSG:4326 or EPSG:3857, which
      // the document does not state — so this is a gamble until we open it.
      return 1;
    case 'wms':
      return 1;
    case 'wmts':
      // With a `template` a WMTS source is an XYZ source in WMTS clothing and
      // needs no capabilities fetch, so it scores as one. Without it, this
      // client cannot build a tile URL at all.
      return (source as { template?: string }).template ? 3 : 0;
    case 'maplibre-style':
      return 0;
    default:
      return 0;
  }
}

/**
 * Walk the containing source then its alternates and choose one delivery.
 * Records why, because a reader who published both needs to know which the
 * client took.
 */
export function chooseDelivery(
  source: Source,
  scope: string,
  diagnostics: Diagnostic[],
  options: ChooseDeliveryOptions = {}
): DeliveryChoice | null {
  const fastTileHosts = options.fastTileHosts ?? FAST_TILE_HOSTS;
  const candidates: DeliveryChoice[] = [{ source, index: -1 }];
  const alternates = source.alternates ?? [];
  alternates.forEach((alt, i) => {
    if (alt.alternates) {
      diagnostics.push({
        scope,
        kind: 'loaded',
        construct: 'alternates',
        message:
          `alternate ${i} ("${alt.type}") carries its own \`alternates\`, which the spec ` +
          'forbids; the nested list is ignored.'
      });
    }
    candidates.push({ source: { ...alt, alternates: undefined }, index: i });
  });

  if (alternates.length === 0) {
    return supportability(source) > 0 ? candidates[0]! : null;
  }

  const scored = candidates.map((c) => ({ ...c, score: supportability(c.source) }));
  const supported = scored.filter((c) => c.score > 0);
  if (supported.length === 0) {
    diagnostics.push({
      scope,
      kind: 'skipped',
      construct: 'alternates',
      message:
        `none of the ${scored.length} deliveries is supported here ` +
        `(${scored.map((c) => c.source.type).join(', ')}); the layer is skipped.`
    });
    return null;
  }

  const first = supported[0]!;
  // Take a later entry only when it is strictly better by this renderer's cost
  // model, never merely different — and never *prefer* an entry declaring
  // `purpose: "lower-fidelity"` or `"rendered"` over a readable earlier one
  // (the spec's SHOULD NOT); such entries are still used when nothing before
  // them is supported.
  const upgradeable = supported.filter(
    (c) =>
      c === first ||
      (c.source.purpose !== 'lower-fidelity' && c.source.purpose !== 'rendered')
  );
  let best = upgradeable.reduce((a, b) => (b.score > a.score ? b : a));

  // Client preference: a tile service on a fast tile host wins over every
  // other renderable delivery, canonical included. Walk order breaks ties.
  const fast = supported.find((c) => isFastTileDelivery(c.source, fastTileHosts));
  const fastPreferred = fast !== undefined && fast !== best;
  if (fast && fastPreferred) best = fast;

  if (fastPreferred && best.index !== -1) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'alternates',
      message:
        `rendered alternate ${best.index} (\`${best.source.type}\`) rather than the canonical ` +
        `\`${source.type}\` source: its host is a preferred fast tile host.`
    });
  } else if (best.index !== -1) {
    /*
     * Any delivery but the containing one is a non-canonical delivery, and
     * "where a client renders a delivery other than the canonical `source` …
     * the status is `approximated` with a reason naming what changed — not
     * `loaded`". Where the entry declares a `purpose`, that is the thing the
     * reader needs named: "when it does take one it SHOULD report the layer
     * approximated naming the purpose" — `rendered` and `lower-fidelity` in
     * particular change what the reader sees, which `size` cannot express.
     */
    const purpose = best.source.purpose;
    const beat = best === first ? 'is the first delivery this client supports' : 'serves it better';
    diagnostics.push({
      scope,
      kind: 'approximated',
      construct: 'alternates',
      message:
        `rendered alternate ${best.index} (\`${best.source.type}\`` +
        (purpose ? `, purpose: "${purpose}"` : ', no declared purpose') +
        `) rather than the canonical \`${source.type}\` source: it ${beat}. ` +
        (purpose ? `${PURPOSE_MEANING[purpose] ?? ''} ` : '') +
        'The reader is not looking at the canonical delivery the provenance and catalog links ' +
        'point at.'
    });
  } else if (supported.length > 1) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'alternates',
      message:
        `used the canonical \`${first.source.type}\` delivery; ` +
        `${supported.length - 1} alternate(s) available.`
    });
  }

  const unsupportedTypes = scored.filter((c) => c.score === 0).map((c) => c.source.type);
  if (unsupportedTypes.length > 0) {
    diagnostics.push({
      scope,
      kind: 'loaded',
      construct: 'alternates',
      message: `skipped unsupported deliveries: ${unsupportedTypes.join(', ')}`
    });
  }

  return { source: best.source, index: best.index };
}
