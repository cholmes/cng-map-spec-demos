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

import type { Diagnostic, Source } from '../types.js';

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
  diagnostics: Diagnostic[]
): DeliveryChoice | null {
  const candidates: DeliveryChoice[] = [{ source, index: -1 }];
  const alternates = source.alternates ?? [];
  alternates.forEach((alt, i) => {
    if (alt.alternates) {
      diagnostics.push({
        scope,
        kind: 'info',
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
      kind: 'unsupported',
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
  const best = upgradeable.reduce((a, b) => (b.score > a.score ? b : a));

  if (best !== first) {
    diagnostics.push({
      scope,
      kind: 'info',
      construct: 'alternates',
      message:
        `took alternate ${best.index} (\`${best.source.type}\`) over the canonical ` +
        `\`${first.source.type}\` delivery: a tiled delivery streams, while a whole-file read ` +
        'blocks until the entire file is parsed and the document carries no size hint. The spec ' +
        'permits this ("MAY instead pick a later supported entry that serves it better"), but a ' +
        'publisher reading the document cannot predict it.'
    });
  } else if (supported.length > 1) {
    diagnostics.push({
      scope,
      kind: 'info',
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
      kind: 'info',
      construct: 'alternates',
      message: `skipped unsupported deliveries: ${unsupportedTypes.join(', ')}`
    });
  }

  return { source: best.source, index: best.index };
}
