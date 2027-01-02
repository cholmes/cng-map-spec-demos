// Document operations: base resolution, absolutize, fork, lineage, export.

import { MAP_MEDIA_TYPE, MAP_VERSION, type Layer, type Link, type MapDocument } from './types.ts';
import { overlays } from './validate.ts';

const clone = <T,>(value: T): T => structuredClone(value);

export function linksOf(doc: MapDocument): Link[] {
  return Array.isArray(doc.links) ? doc.links : [];
}

export function linkRel(doc: MapDocument, rel: string): Link | undefined {
  return linksOf(doc).find((l) => l.rel === rel);
}

export function linksRel(doc: MapDocument, rel: string): Link[] {
  return linksOf(doc).filter((l) => l.rel === rel);
}

/**
 * The base a relative reference resolves against: "the map's `self` link if
 * present, otherwise … the URL the document was retrieved from". A document
 * with neither has no base at all.
 */
export function documentBase(doc: MapDocument, retrievedFrom?: string): string | undefined {
  return linkRel(doc, 'self')?.href ?? retrievedFrom;
}

/** True when `href` is already absolute (any scheme, including blob: and local:). */
export function isAbsolute(href: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href);
}

function resolve(href: string | undefined, base: string | undefined): string | undefined {
  if (typeof href !== 'string' || href === '') return href;
  if (isAbsolute(href)) return href;
  if (!base) return href;
  try {
    // A tile template survives new URL() only percent-encoded; put the braces back.
    return new URL(href, base).toString().replace(/%7B/gi, '{').replace(/%7D/gi, '}');
  } catch {
    return href;
  }
}

function absolutizeLayer(layer: Layer, base: string | undefined): Layer {
  const out = clone(layer);
  if (typeof out.source.href === 'string') out.source.href = resolve(out.source.href, base) as string;
  for (const alternate of out.source.alternates ?? []) {
    if (typeof alternate.href === 'string') alternate.href = resolve(alternate.href, base) as string;
  }
  if (out.style?.href) out.style.href = resolve(out.style.href, base) as string;
  if (out.provenance?.href) out.provenance.href = resolve(out.provenance.href, base) as string;
  for (const entry of out.legend?.entries ?? []) {
    if (entry.symbol.type === 'image') entry.symbol.href = resolve(entry.symbol.href, base) as string;
  }
  return out;
}

/**
 * Make every relative reference absolute against the document's base.
 *
 * The spec: "Clients that fork or re-save a map to a new location MUST
 * absolutize all relative references first", and a document shared without a
 * retrieval URL "MUST use absolute references, and editors MUST absolutize
 * when exporting or sharing them". So this is called on every fork, every
 * share link and every download.
 */
export function absolutizeMap(doc: MapDocument, retrievedFrom?: string): MapDocument {
  const base = documentBase(doc, retrievedFrom);
  const out = clone(doc);
  if (out.basemap) out.basemap = absolutizeLayer(out.basemap, base);
  if (Array.isArray(out.layers)) out.layers = out.layers.map((l) => absolutizeLayer(l, base));
  for (const entry of out.legend?.entries ?? []) {
    if (entry.symbol.type === 'image') entry.symbol.href = resolve(entry.symbol.href, base) as string;
  }
  if (Array.isArray(out.links)) out.links = out.links.map((l) => ({ ...l, href: resolve(l.href, base) ?? l.href }));
  // A data: URI is already absolute, so `resolve` leaves it alone.
  if (typeof out.thumbnail === 'string') out.thumbnail = resolve(out.thumbnail, base) as string;
  return out;
}

/** References that are still relative after absolutize (i.e. there was no base). */
export function unresolvedReferences(doc: MapDocument): string[] {
  const out: string[] = [];
  const check = (href: unknown, what: string): void => {
    if (typeof href === 'string' && href !== '' && !isAbsolute(href)) out.push(`${what}: ${href}`);
  };
  const layer = (l: Layer, at: string): void => {
    check(l.source.href, `${at}.source.href`);
    (l.source.alternates ?? []).forEach((a, i) => check(a.href, `${at}.source.alternates[${i}].href`));
    check(l.style?.href, `${at}.style.href`);
    check(l.provenance?.href, `${at}.provenance.href`);
  };
  if (doc.basemap) layer(doc.basemap, 'basemap');
  overlays(doc).forEach((l, i) => layer(l, `layers[${i}]`));
  linksOf(doc).forEach((l, i) => check(l.href, `links[${i}].href`));
  check(doc.thumbnail, 'thumbnail');
  return out;
}

/** Layers whose bytes live only in this browser session (drag-and-drop). */
export function localLayers(doc: MapDocument): Layer[] {
  const all = doc.basemap ? [doc.basemap, ...overlays(doc)] : overlays(doc);
  return all.filter((l) => l.source.local === true && l.source.type !== 'geojson');
}

/**
 * A layer whose bytes are local but whose format can be embedded: the spec
 * allows inline `geojson`, which is the only local layer that survives a share.
 */
export function inlinableLocalLayers(doc: MapDocument): Layer[] {
  const all = doc.basemap ? [doc.basemap, ...overlays(doc)] : overlays(doc);
  return all.filter((l) => l.source.local === true && l.source.type === 'geojson' && l.source['data'] !== undefined);
}

export interface ForkOptions {
  /** New id. Defaults to `<old id>-remix` or a generated one. */
  id?: string;
  /** New title. Defaults to `<old title> (remix)`. */
  title?: string;
  /** Where the original lives, if the document has no `self` link. */
  retrievedFrom?: string;
  /** Clock, for tests. */
  now?: () => Date;
}

/**
 * Fork a map: absolutize, drop `self` and `thumbnail`, record `derived_from`,
 * refresh the `uses` set, and reset timestamps. The result is a new map that
 * points back at the one it came from.
 *
 * "A fork inherits `thumbnail` from its parent, so until it is saved its card
 * shows a picture of a map that no longer exists — including layers the forker
 * removed. A client that forks a map SHOULD drop `thumbnail` or regenerate it,
 * and MUST NOT carry it over as the fork's own." This client drops it; the app
 * captures a new one on save.
 */
export function forkMap(doc: MapDocument, options: ForkOptions = {}): MapDocument {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const origin = documentBase(doc, options.retrievedFrom);
  const out = absolutizeMap(doc, options.retrievedFrom);

  const previousDerivedFrom = linksRel(out, 'derived_from');
  const kept = linksOf(out).filter((l) => l.rel !== 'self' && l.rel !== 'derived_from' && l.rel !== 'thumbnail' && l.rel !== 'uses');

  const links: Link[] = [...kept];
  if (origin) {
    links.push({ href: origin, rel: 'derived_from', type: MAP_MEDIA_TYPE, ...(doc.title ? { title: doc.title } : {}) });
  } else {
    // No base and no self link: the lineage cannot be expressed as a URL. The
    // ancestor's own derived_from chain is kept so the trail is not lost.
    links.push(...previousDerivedFrom);
  }
  links.push(...usesLinks(out));

  out.map_version = out.map_version || MAP_VERSION;
  out.id = options.id ?? `${doc.id ?? 'map'}-remix-${Math.random().toString(36).slice(2, 8)}`;
  // A fork of a fork is still one remix: don't stack the suffix.
  out.title = options.title ?? (/\(remix\)\s*$/i.test(doc.title) ? doc.title : `${doc.title} (remix)`);
  out.created = now;
  out.updated = now;
  out.links = links;
  // The parent's picture is a picture of the parent. The `thumbnail` link rel
  // is already out of `kept`, so this is the field and nothing else.
  delete out.thumbnail;
  return out;
}

/**
 * One `uses` link per distinct `provenance.href`, with `type` set — the spec's
 * SHOULD for a map's dataset lineage. Existing non-provenance `uses` links are
 * not invented here; callers merge.
 */
export function usesLinks(doc: MapDocument): Link[] {
  const seen = new Map<string, Link>();
  const all = doc.basemap ? [doc.basemap, ...overlays(doc)] : overlays(doc);
  for (const layer of all) {
    const href = layer.provenance?.href;
    if (!href || seen.has(href)) continue;
    seen.set(href, {
      href,
      rel: 'uses',
      type: layer.provenance?.type ?? 'application/json',
      ...(layer.title ? { title: layer.title } : {}),
    });
  }
  return [...seen.values()];
}

/** Rewrite `uses` links so they match the current provenance set. */
export function refreshUses(doc: MapDocument): MapDocument {
  const out = clone(doc);
  out.links = [...linksOf(out).filter((l) => l.rel !== 'uses'), ...usesLinks(out)];
  return out;
}

export interface LineageEntry {
  rel: 'derived_from' | 'uses';
  href: string;
  title?: string;
  type?: string;
}

/** Everything the "lineage" view shows: where the map came from, what it uses. */
export function lineage(doc: MapDocument): LineageEntry[] {
  const out: LineageEntry[] = [];
  for (const rel of ['derived_from', 'uses'] as const) {
    for (const link of linksRel(doc, rel)) {
      out.push({ rel, href: link.href, ...(link.title ? { title: link.title } : {}), ...(link.type ? { type: link.type } : {}) });
    }
  }
  return out;
}

// --- carried fields ----------------------------------------------------------
//
// The spec's exporter conformance names three fates for a field: represented,
// dropped (and surfaced), and *carried* — "a field the exporter stashed on
// open and wrote back byte for byte, having never represented it and never let
// the user edit it". "An exporter MUST surface carried fields too, distinct
// from dropped, and one note per class of field is enough."
//
// The sets below are a statement about THIS client (remix): everything it
// draws, edits, or honours. A key outside them is round-tripped untouched by
// the `[key: string]: unknown` passthrough and never shown, which is exactly
// the carried case.

/** Document fields this client represents: drawn, edited, or honoured. */
const REPRESENTED_DOC = new Set([
  'map_version', 'type', 'id', 'title', 'description', 'attribution', 'license',
  'created', 'updated', 'keywords', 'thumbnail', 'view', 'extent', 'interaction',
  'projection', 'basemap', 'layers', 'groups', 'legend', 'links',
  // Managed, not carried: declareExtensions() rewrites it on every export.
  'extensions',
  // The maplibre vendor extension's map-level fields, honoured by the engine.
  'maplibre:terrain', 'maplibre:sky', 'maplibre:light', 'maplibre:projection', 'maplibre:transition',
]);

/** Layer fields this client represents. `description` is notably absent. */
const REPRESENTED_LAYER = new Set([
  'id', 'title', 'attribution', 'bbox', 'source', 'provenance', 'style',
  'opacity', 'visible', 'minzoom', 'maxzoom', 'slot', 'group',
  'popup', 'tooltip', 'highlight', 'legend',
]);

/** Link relations this client gives a view: hosted-share and the lineage dialog. */
const REPRESENTED_LINK_RELS = new Set(['self', 'derived_from', 'uses']);

/**
 * One note per class of field this client writes back without ever having
 * shown it or let the user edit it — the spec's "carried" category, surfaced
 * at export time distinct from dropped (this client drops nothing).
 */
export function carriedFieldNotes(doc: MapDocument): string[] {
  const notes: string[] = [];
  for (const key of Object.keys(doc).sort()) {
    if (REPRESENTED_DOC.has(key) || doc[key] === undefined) continue;
    notes.push(`\`${key}\`: written back exactly as given; this client holds no ${key} state.`);
  }
  const layers = doc.basemap ? [doc.basemap, ...overlays(doc)] : overlays(doc);
  const counts = new Map<string, number>();
  for (const layer of layers) {
    for (const key of Object.keys(layer)) {
      if (REPRESENTED_LAYER.has(key) || layer[key] === undefined) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const [key, n] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    notes.push(`\`${key}\` on ${n} layer${n === 1 ? '' : 's'}: written back exactly as given; this client holds no ${key} state.`);
  }
  const rels = new Map<string, number>();
  for (const link of linksOf(doc)) {
    if (REPRESENTED_LINK_RELS.has(link.rel)) continue;
    rels.set(link.rel, (rels.get(link.rel) ?? 0) + 1);
  }
  for (const [rel, n] of [...rels.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    notes.push(`${n} \`${rel}\` link${n === 1 ? '' : 's'}: written back exactly as given; this client has no view for the relation.`);
  }
  return notes;
}

/** An empty, valid map: the blank canvas an editor starts from. */
export function blankMap(title = 'Untitled map', now: () => Date = () => new Date()): MapDocument {
  const stamp = now().toISOString();
  return {
    map_version: MAP_VERSION,
    type: 'Map',
    id: `map-${Math.random().toString(36).slice(2, 10)}`,
    title,
    created: stamp,
    updated: stamp,
    layers: [],
  };
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A 4-element WGS 84 box from a 4- or 6-element bbox. */
export function flatten(bbox: number[] | undefined): [number, number, number, number] | undefined {
  if (!bbox) return undefined;
  const box = bbox.length === 6 ? [bbox[0], bbox[1], bbox[3], bbox[4]] : bbox;
  if (box.length !== 4 || !box.every(isNum)) return undefined;
  return [box[0] as number, box[1] as number, box[2] as number, box[3] as number];
}

/** The union of the layer bboxes that are present. */
export function layersBBox(doc: MapDocument): [number, number, number, number] | undefined {
  let out: [number, number, number, number] | undefined;
  for (const layer of overlays(doc)) {
    const box = flatten(layer.bbox);
    if (!box) continue;
    out = out
      ? [Math.min(out[0], box[0]), Math.min(out[1], box[1]), Math.max(out[2], box[2]), Math.max(out[3], box[3])]
      : box;
  }
  return out;
}

/**
 * The document's effective bbox: `extent.bbox` if present, else the union of
 * layer bboxes — the order the spec gives for both the default `view` and the
 * maps-catalog Item geometry.
 */
export function effectiveBBox(doc: MapDocument): [number, number, number, number] | undefined {
  return flatten(doc.extent?.bbox) ?? layersBBox(doc);
}

export interface StacItemOptions {
  /** Absolute URL the map document is (or will be) published at. */
  mapHref: string;
  /** Absolute URL of the Item itself, for its `self` link. */
  selfHref?: string;
  /** The maps Collection this Item belongs to. */
  collection?: string;
  collectionHref?: string;
  thumbnailHref?: string;
  now?: () => Date;
}

/**
 * The map as a STAC Item for a maps catalog, per "Best practice: a maps
 * catalog": the map document as an asset with roles ["map", "data"], geometry
 * from the map's extent, `datetime` from `updated`, and the map's
 * derived_from/uses links mirrored so lineage is visible without fetching the
 * map.
 */
export function mapToStacItem(doc: MapDocument, options: StacItemOptions): Record<string, unknown> {
  const box = effectiveBBox(doc);
  const datetime = doc.updated ?? doc.created ?? (options.now ?? (() => new Date()))().toISOString();
  const links: Record<string, unknown>[] = [];
  if (options.selfHref) links.push({ href: options.selfHref, rel: 'self', type: 'application/geo+json' });
  if (options.collectionHref) {
    links.push({ href: options.collectionHref, rel: 'collection', type: 'application/json' });
    links.push({ href: options.collectionHref, rel: 'parent', type: 'application/json' });
  }
  for (const link of linksOf(doc)) {
    if (link.rel === 'derived_from' || link.rel === 'uses') {
      links.push({ href: link.href, rel: link.rel, type: link.type ?? MAP_MEDIA_TYPE, ...(link.title ? { title: link.title } : {}) });
    }
  }
  // `thumbnail` is a document field now, not a link rel. A data URI is not a
  // sensible STAC asset href, so it is left out of the Item rather than
  // inlined into a catalog others will crawl.
  const inline = typeof doc.thumbnail === 'string' && doc.thumbnail.startsWith('data:');
  const thumbnail = options.thumbnailHref ?? (inline ? undefined : doc.thumbnail);

  return {
    stac_version: '1.1.0',
    type: 'Feature',
    id: doc.id ?? 'map',
    geometry: box
      ? {
          type: 'Polygon',
          coordinates: [[[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]]]],
        }
      : null,
    ...(box ? { bbox: box } : {}),
    properties: {
      title: doc.title,
      ...(doc.description ? { description: doc.description } : {}),
      datetime,
      ...(doc.created ? { created: doc.created } : {}),
      ...(doc.updated ? { updated: doc.updated } : {}),
      ...(doc.keywords ? { keywords: doc.keywords } : {}),
      ...(doc.license ? { license: doc.license } : {}),
    },
    ...(options.collection ? { collection: options.collection } : {}),
    assets: {
      map: { href: options.mapHref, type: MAP_MEDIA_TYPE, title: 'Map document', roles: ['map', 'data'] },
      ...(thumbnail ? { thumbnail: { href: thumbnail, type: thumbnail.endsWith('.webp') ? 'image/webp' : 'image/png', roles: ['thumbnail'] } } : {}),
    },
    links,
  };
}
