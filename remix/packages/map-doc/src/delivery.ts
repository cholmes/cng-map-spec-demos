// Alternate deliveries.
//
// "A Layer still has exactly one `source` — the canonical one, which
// provenance and catalog links refer to — and that source MAY list
// `alternates`. … Clients walk the containing source first, then `alternates`
// in order, and pick the delivery to attempt. … A client MUST render at most
// one delivery per layer, and SHOULD report when the rendered delivery is not
// the canonical source."
//
// Two rules decide, in this order:
//
//   `purpose` first. "A client SHOULD NOT prefer a `lower-fidelity` or
//   `rendered` entry over a `primary` it can read natively unless its own
//   capabilities force it" — and `fallback` is by definition "for environments
//   that cannot read the ones before it", so an environment that CAN read them
//   has no business taking it. Scoring by source type alone is what the spec
//   calls "a guess about intent", and it is how this client used to reach for
//   a fallback tile service over a file it reads perfectly well.
//
//   Then the type score, among the entries that survive: a tile service that
//   already serves the data beats range-reading the archive, which beats
//   reading a whole file into memory.
//
// When a degrading entry IS the only one left, the layer is reported
// `approximated` naming the purpose — which is what `Delivery.purpose` carries
// out to the status vocabulary.

import type { Layer, Source, SourcePurpose, SourceType } from './types.ts';

export interface Delivery {
  source: Source;
  /** 0 for the canonical source, 1-based for an alternate. */
  position: number;
  canonical: boolean;
  /** The entry's declared `purpose`; the containing source is `primary` by definition. */
  purpose: SourcePurpose;
  /** Set when the purpose says the reader is seeing less than the document asks for. */
  degrading?: boolean;
  /** Why this one, for the UI. */
  reason: string;
}

/**
 * Purposes that change what the reader sees rather than how fast they see it.
 * `size` answers "faster"; these are the cases the spec says to report.
 */
const DEGRADING: readonly SourcePurpose[] = ['fallback', 'lower-fidelity', 'rendered'];

export const isDegradingPurpose = (purpose: string | undefined): boolean => DEGRADING.includes(purpose as SourcePurpose);

/** The entry's purpose, defaulting as the spec does. */
function purposeOf(source: Source, canonical: boolean): SourcePurpose {
  if (canonical) return 'primary';
  return typeof source.purpose === 'string' && (['primary', 'faster', 'fallback', 'lower-fidelity', 'rendered'] as string[]).includes(source.purpose)
    ? (source.purpose as SourcePurpose)
    : 'primary';
}

/**
 * How well this client serves each delivery, higher is better. Ready-made
 * tiles beat an archive this client must index itself, which beats a whole
 * file it must read into memory.
 */
const PREFERENCE: Record<SourceType, number> = {
  tilejson: 5,
  xyz: 5,
  'ogc-tiles': 4,
  wmts: 4,
  pmtiles: 3,
  'maplibre-style': 3,
  wms: 2,
  cog: 2,
  geojson: 1,
  flatgeobuf: 1,
  geoparquet: 1,
  // Data the document does not carry; never preferable to a fetchable delivery.
  local: 0,
};

/** Every delivery of a source, canonical first, in the author's order. */
export function deliveries(source: Source): Delivery[] {
  const entry = (candidate: Source, position: number, reason: string): Delivery => {
    const purpose = purposeOf(candidate, position === 0);
    return {
      source: candidate,
      position,
      canonical: position === 0,
      purpose,
      ...(isDegradingPurpose(purpose) ? { degrading: true } : {}),
      reason,
    };
  };
  const total = (source.alternates ?? []).length;
  return [entry(source, 0, 'the canonical source'), ...(source.alternates ?? []).map((alternate, i) => entry(alternate, i + 1, `alternate ${i + 1} of ${total}`))];
}

/**
 * The delivery to render. `supports` says which deliveries this client can
 * draw at all — a predicate on the whole Source, not just its type, because
 * "support is not binary": a `wmts` entry with no `template` is a type this
 * client draws and a delivery it cannot.
 *
 * Among the deliveries it can draw, a degrading `purpose` is taken only when
 * nothing else is left; within either set the highest type preference wins,
 * ties going to the earlier entry so the author's order decides between equals.
 */
export function chooseDelivery(source: Source, supports: (candidate: Source) => boolean = () => true): Delivery | undefined {
  const usable = deliveries(source).filter((d) => supports(d.source));
  if (!usable.length) return undefined;
  const preferred = usable.filter((d) => !d.degrading);
  const pool = preferred.length ? preferred : usable;
  let best = pool[0] as Delivery;
  for (const candidate of pool.slice(1)) {
    if ((PREFERENCE[candidate.source.type] ?? 0) > (PREFERENCE[best.source.type] ?? 0)) best = candidate;
  }
  if (best.canonical) return best;
  return {
    ...best,
    reason: best.degrading
      ? `served as ${best.source.type} (purpose "${best.purpose}") because this client cannot read the ${source.type} source`
      : `served as ${best.source.type}${best.purpose === 'primary' ? '' : ` (purpose "${best.purpose}")`} rather than reading the ${source.type} source directly`,
  };
}

/** The layer as it will actually be drawn: source replaced by the delivery. */
export function layerAsDelivered(layer: Layer, supports?: (candidate: Source) => boolean): { layer: Layer; delivery: Delivery | undefined } {
  const delivery = chooseDelivery(layer.source, supports);
  if (!delivery || delivery.canonical) return { layer, delivery };
  const { alternates: _alternates, ...rest } = layer.source;
  return { layer: { ...layer, source: { ...rest, ...delivery.source } as Source }, delivery };
}

/**
 * Add an alternate delivery, keeping the canonical source where it is.
 *
 * The spec's rule for editors — "Editors that rewrite a source MUST drop or
 * re-verify `alternates`" — is why this never swaps the canonical source for
 * the faster one: a fork that re-pointed the source would silently carry a
 * stale alternate list.
 */
export function withAlternate(source: Source, alternate: Source): Source {
  const { alternates: _nested, ...entry } = alternate;
  const existing = (source.alternates ?? []).filter((a) => !(a.type === entry.type && a.href === entry.href));
  return { ...source, alternates: [...existing, entry as Source] } as Source;
}
