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
//
// FAILOVER. Choosing is not the end of it: "a client MAY fall back to a later
// delivery when the chosen one fails to load". So the two rules above produce
// an ORDER, not just a winner — `deliveryOrder()` — and a delivery that dies
// on the network hands over to the next one in it rather than leaving a dead
// layer. One taken that way is reported the same as one taken by choice: a
// degrading purpose is named, because the reader is still seeing less than the
// document asks for.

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

/**
 * Hosts whose tile services this client prefers over every other delivery it
 * can draw. A client preference, not a spec rule: the portolan registry serves
 * tiles it knows to be fast, so a `tilejson` or `xyz` delivery from one of
 * these hosts (the host itself or any subdomain) is taken ahead of a readable
 * canonical such as pmtiles. Callers may pass their own list to
 * `deliveryOrder`, `chooseDelivery`, `deliveryAfter` or `layerAsDelivered`;
 * this is the default.
 */
export const FAST_TILE_HOSTS: readonly string[] = ['portolan-sdi.org'];

/** The tile service types the fast-host preference applies to. */
const FAST_TILE_TYPES: readonly SourceType[] = ['tilejson', 'xyz'];

/** Whether this delivery is a tile service from one of the preferred hosts. */
export function isFastTileDelivery(source: Source, hosts: readonly string[] = FAST_TILE_HOSTS): boolean {
  if (!FAST_TILE_TYPES.includes(source.type)) return false;
  if (typeof source.href !== 'string') return false;
  let hostname: string;
  try {
    hostname = new URL(source.href).hostname.toLowerCase();
  } catch {
    return false;
  }
  return hosts.some((host) => {
    const wanted = host.toLowerCase();
    return hostname === wanted || hostname.endsWith(`.${wanted}`);
  });
}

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
 * nothing else is left; within either set a tile service from a fast host
 * (see `FAST_TILE_HOSTS`) comes first, then the highest type preference wins,
 * ties going to the earlier entry so the author's order decides between equals.
 */
export function deliveryOrder(source: Source, supports: (candidate: Source) => boolean = () => true, fastTileHosts: readonly string[] = FAST_TILE_HOSTS): Delivery[] {
  const usable = deliveries(source).filter((d) => supports(d.source));
  const fast = (d: Delivery): number => (isFastTileDelivery(d.source, fastTileHosts) ? 1 : 0);
  // Sort is stable, so equal rankings keep the author's order.
  const ranked = (pool: Delivery[]): Delivery[] => [...pool].sort((a, b) => fast(b) - fast(a) || (PREFERENCE[b.source.type] ?? 0) - (PREFERENCE[a.source.type] ?? 0));
  const order = [...ranked(usable.filter((d) => !d.degrading)), ...ranked(usable.filter((d) => d.degrading))];
  return order.map((delivery) =>
    delivery.canonical
      ? delivery
      : {
          ...delivery,
          reason: delivery.degrading
            ? `served as ${delivery.source.type} (purpose "${delivery.purpose}") because this client cannot read the ${source.type} source`
            : `served as ${delivery.source.type}${delivery.purpose === 'primary' ? '' : ` (purpose "${delivery.purpose}")`} rather than reading the ${source.type} source directly`,
        },
  );
}

export function chooseDelivery(source: Source, supports: (candidate: Source) => boolean = () => true, fastTileHosts: readonly string[] = FAST_TILE_HOSTS): Delivery | undefined {
  return deliveryOrder(source, supports, fastTileHosts)[0];
}

/**
 * The delivery to try after one that FAILED TO LOAD — "a client MAY fall back
 * to a later delivery when the chosen one fails to load".
 *
 * The reason says the earlier delivery failed rather than that this client
 * cannot read it: the two are different facts, and only one of them is about
 * the server.
 */
export function deliveryAfter(source: Source, failed: Delivery, supports: (candidate: Source) => boolean = () => true, fastTileHosts: readonly string[] = FAST_TILE_HOSTS): Delivery | undefined {
  const order = deliveryOrder(source, supports, fastTileHosts);
  const at = order.findIndex((d) => d.position === failed.position);
  const next = at < 0 ? undefined : order[at + 1];
  if (!next) return undefined;
  return {
    ...next,
    reason: `served as ${next.source.type}${next.purpose === 'primary' ? '' : ` (purpose "${next.purpose}")`} because the ${failed.source.type} delivery before it failed to load`,
  };
}

/**
 * Whether a failure report is about the delivery currently being attempted —
 * or the echo of one an earlier failover already answered.
 *
 * A failed load is reported twice: the add call rejects AND the manager fires
 * its error event, and both routes converge on the failover. The first report
 * acts — it removes the dead attempt and starts the next delivery in
 * `deliveryOrder` — so by the time the second arrives, the attempt it
 * describes is gone and a NEW delivery is loading under the same layer id.
 * Acting again on that echo tears down a delivery that never failed: the
 * ring-of-fire faults layer lost its perfectly healthy pmtiles primary to the
 * echo of the tilejson failure before it, and landed on the geoparquet
 * fallback the order puts last.
 *
 * `entryStatus` is the manager's CURRENT entry for the layer. A failure the
 * manager has recorded leaves the entry `'error'`; an entry that is
 * `'loading'` or `'ready'` is a newer attempt the report cannot be about, so
 * the report is stale. No entry at all means the current attempt never
 * reached the manager's list (it threw while validating), which only the
 * current attempt can explain — a failed LOAD stays listed as an error.
 *
 * `handledPosition` is the delivery position already failed over FROM. It
 * catches the one echo `entryStatus` cannot: a failure with no delivery left
 * after it removes nothing, so its dead entry is still `'error'` when the
 * twin report arrives.
 */
export function actOnFailure(attempt: Delivery, handledPosition: number | undefined, entryStatus: 'loading' | 'ready' | 'error' | undefined): boolean {
  if (entryStatus === 'loading' || entryStatus === 'ready') return false;
  return handledPosition !== attempt.position;
}

/** The layer as one named delivery will draw it: source replaced, alternates dropped. */
export function withDelivery(layer: Layer, delivery: Delivery): Layer {
  if (delivery.canonical) return layer;
  const { alternates: _alternates, ...rest } = layer.source;
  return { ...layer, source: { ...rest, ...delivery.source } as Source };
}

/** The layer as it will actually be drawn: source replaced by the delivery. */
export function layerAsDelivered(layer: Layer, supports?: (candidate: Source) => boolean, fastTileHosts: readonly string[] = FAST_TILE_HOSTS): { layer: Layer; delivery: Delivery | undefined } {
  const delivery = chooseDelivery(layer.source, supports, fastTileHosts);
  if (!delivery) return { layer, delivery };
  return { layer: withDelivery(layer, delivery), delivery };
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
