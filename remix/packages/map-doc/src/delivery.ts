// Alternate deliveries.
//
// "A Layer still has exactly one `source` — the canonical one, which
// provenance and catalog links refer to — and that source MAY list
// `alternates`. … Clients walk the containing source first, then `alternates`
// in order, and use the first delivery they support; a client MAY instead pick
// a later supported entry that serves it better. A client MUST render at most
// one delivery per layer."
//
// This client takes the MAY: a tile service that already serves the data beats
// range-reading the archive, so a supported alternate with a better score wins
// even when the canonical source is supported too.

import type { Layer, Source, SourceType } from './types.ts';

export interface Delivery {
  source: Source;
  /** 0 for the canonical source, 1-based for an alternate. */
  position: number;
  canonical: boolean;
  /** Why this one, for the UI. */
  reason: string;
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
  const out: Delivery[] = [{ source, position: 0, canonical: true, reason: 'the canonical source' }];
  (source.alternates ?? []).forEach((alternate, i) => {
    out.push({ source: alternate, position: i + 1, canonical: false, reason: `alternate ${i + 1} of ${(source.alternates ?? []).length}` });
  });
  return out;
}

/**
 * The delivery to render. `supports` says which source types this client can
 * draw at all; among those, the highest-preference one wins, ties going to the
 * earlier entry (so the author's order still decides between equals).
 */
export function chooseDelivery(source: Source, supports: (type: SourceType) => boolean = () => true): Delivery | undefined {
  const usable = deliveries(source).filter((d) => supports(d.source.type));
  if (!usable.length) return undefined;
  let best = usable[0] as Delivery;
  for (const candidate of usable.slice(1)) {
    const better = (PREFERENCE[candidate.source.type] ?? 0) > (PREFERENCE[best.source.type] ?? 0);
    if (better) best = candidate;
  }
  if (best.canonical) return best;
  return {
    ...best,
    reason: `served as ${best.source.type} rather than reading the ${source.type} source directly`,
  };
}

/** The layer as it will actually be drawn: source replaced by the delivery. */
export function layerAsDelivered(layer: Layer, supports?: (type: SourceType) => boolean): { layer: Layer; delivery: Delivery | undefined } {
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
