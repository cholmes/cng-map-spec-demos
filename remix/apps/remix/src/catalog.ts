// Adding data from a STAC catalog, preferring the Portolan tile service.
//
// @cngeo/stac's `layersFromCollection` answers "how would a map show this
// collection?" without a fetch, and that answer is converted into Layer
// Objects. Then the tile service is consulted: if the collection's catalog is
// hosted at tiles.portolan-sdi.org, its TileJSON is faster than range-reading
// the archive, and for a Zarr raster (which `layersFromCollection` reports as
// `unsupported`) it is the only thing a browser can draw at all.

import { layersFromCollection } from '@cngeo/stac';
import type { LayerSpec } from '@cngeo/spec';
import {
  boundsAsWgs84,
  fromLayerSpec,
  TileService,
  withAlternate,
  withPreset,
  type HostedStyle,
  type Layer,
  type TileServiceMatch,
} from '@cng-map-remix/map-doc';

export interface CatalogCollection {
  /** The collection document's own absolute URL. */
  url: string;
  id: string;
  title: string;
  description?: string;
  thumbnail?: string;
  /** The root catalog URL, which is the tile service's join key. */
  rootUrl?: string;
  doc: Record<string, unknown>;
}

export interface CandidateLayer {
  /** A stable key for the UI. */
  key: string;
  title: string;
  /** Why it cannot be drawn, if it cannot. */
  reason?: string;
  layer?: Layer;
  /** Where the bytes come from, for the UI to show. */
  delivery: 'tile-service' | 'direct' | 'none';
  /** Hosted stylesheet choices for this layer, default first. */
  styles: { id: string; title: string; url: string; isDefault: boolean }[];
  /** Raster presets, when the layer came from the raster branch. */
  presets?: string[];
  collection: CatalogCollection;
}

const service = new TileService();

const asArray = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? (value as Record<string, unknown>[]) : []);

function absolute(href: unknown, base: string): string | undefined {
  if (typeof href !== 'string' || !href) return undefined;
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
}

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return (await response.json()) as Record<string, unknown>;
}

/**
 * Resolve a URL the user pasted into collections. A Collection is itself; a
 * Catalog is crawled one level down (deeper would be a crawler, not a paste
 * box), and each child Collection is fetched.
 */
export async function collectionsFrom(url: string, onProgress?: (text: string) => void): Promise<CatalogCollection[]> {
  onProgress?.('Fetching…');
  const doc = await fetchJson(url);
  const type = doc['type'];
  const self = absolute((asArray(doc['links']).find((l) => l['rel'] === 'self')?.['href'] as string) ?? url, url) ?? url;
  const root = absolute(asArray(doc['links']).find((l) => l['rel'] === 'root')?.['href'], self) ?? self;

  if (type === 'Collection') return [describe(doc, self, root)];
  if (type !== 'Catalog') throw new Error(`that is a STAC ${String(type)}; paste a Catalog or a Collection`);

  const children = asArray(doc['links'])
    .filter((l) => l['rel'] === 'child')
    .map((l) => absolute(l['href'], self))
    .filter((href): href is string => href !== undefined);
  if (!children.length) throw new Error('that catalog has no child collections');

  const out: CatalogCollection[] = [];
  for (const [index, href] of children.entries()) {
    onProgress?.(`Reading collection ${index + 1} of ${children.length}…`);
    try {
      const child = await fetchJson(href);
      if (child['type'] === 'Collection') out.push(describe(child, href, root));
      // A nested Catalog is listed but not descended into.
    } catch {
      /* a child that will not load is simply not offered */
    }
  }
  if (!out.length) throw new Error('none of that catalog\'s children could be read as Collections');
  return out;
}

function describe(doc: Record<string, unknown>, url: string, rootUrl: string): CatalogCollection {
  const assets = (doc['assets'] ?? {}) as Record<string, Record<string, unknown>>;
  const thumbnail = Object.values(assets).find((a) => Array.isArray(a['roles']) && (a['roles'] as string[]).includes('thumbnail'));
  return {
    url,
    id: String(doc['id'] ?? 'collection'),
    title: String(doc['title'] ?? doc['id'] ?? 'Collection'),
    ...(typeof doc['description'] === 'string' ? { description: doc['description'] } : {}),
    ...(absolute(thumbnail?.['href'], url) ? { thumbnail: absolute(thumbnail?.['href'], url) as string } : {}),
    rootUrl,
    doc,
  };
}

/** Popup attributes from the collection's `table:columns`, if it declares any. */
function popupAttributes(collection: CatalogCollection): string[] {
  const columns = asArray(collection.doc['table:columns']);
  const names = columns
    .map((c) => c['name'])
    .filter((n): n is string => typeof n === 'string')
    .filter((n) => !/^(geometry|geom|wkb_geometry|bbox)$/i.test(n));
  return names.slice(0, 8);
}

function hostedStyleChoices(styles: HostedStyle[]): { id: string; title: string; url: string; isDefault: boolean }[] {
  return styles
    .filter((s) => typeof s.url === 'string' && s.result !== 'error')
    .map((s) => ({ id: s.id, title: s.title ?? s.id, url: s.url, isDefault: s.is_default === true }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

/**
 * What a map could add from one collection.
 *
 * Every candidate keeps `provenance` on the collection document, so the map's
 * `uses` graph is right no matter which delivery was chosen.
 */
export async function candidatesFor(collection: CatalogCollection, options: { preferTileService: boolean }): Promise<CandidateLayer[]> {
  let specs: LayerSpec[] = [];
  try {
    specs = layersFromCollection(collection.doc, { baseUrl: collection.url });
  } catch (cause) {
    return [
      {
        key: `${collection.id}:error`,
        title: collection.title,
        reason: `this collection could not be read: ${(cause as Error).message}`,
        delivery: 'none',
        styles: [],
        collection,
      },
    ];
  }

  let match: TileServiceMatch | null = null;
  if (options.preferTileService && collection.rootUrl) {
    try {
      match = await service.match(collection.rootUrl, collection.id);
    } catch {
      match = null;
    }
  }
  const styles = hostedStyleChoices(match?.styles ?? []);
  const attributes = popupAttributes(collection);

  const out: CandidateLayer[] = [];
  for (const spec of specs) {
    const converted = fromLayerSpec(spec, {
      provenance: { href: collection.url, type: 'application/json', ...(assetKeyOf(spec) ? { asset: assetKeyOf(spec) as string } : {}) },
    });

    if (!converted.ok) {
      // "Nothing drawable" is not the last word: the tile service may have it.
      const viaService = await rasterCandidate(collection, match, attributes);
      if (viaService) {
        out.push(viaService);
        continue;
      }
      out.push({ key: `${collection.id}:${spec.id}`, title: spec.title, reason: converted.reason, delivery: 'none', styles, collection });
      continue;
    }

    let layer = converted.value;
    let delivery: CandidateLayer['delivery'] = 'direct';

    // The tile service serves the same data faster. Since 0.1.0 the spec can
    // say that outright: the archive stays the canonical source — it is what
    // `provenance` and the catalog point at — and the tile endpoint goes in
    // `source.alternates`, where a client that prefers tiles will pick it up
    // and a client that only reads archives still works.
    const tileset = match?.tileset;
    if (tileset?.tilejson_url && layer.source.type === 'pmtiles') {
      const sourceLayers = layer.source['source_layers'];
      layer = {
        ...layer,
        source: withAlternate(layer.source, {
          type: 'tilejson',
          href: tileset.tilejson_url,
          data_type: 'vector',
          ...(Array.isArray(sourceLayers) ? { source_layers: sourceLayers as string[] } : {}),
        }),
        ...(tileset.attribution ? { attribution: tileset.attribution } : {}),
      };
      delivery = 'tile-service';
    }

    // A hosted style beats the collection's own asset: same stylesheet, but
    // the service rewrote it into the pure-portrayal form.
    const defaultStyle = styles.find((s) => s.isDefault) ?? styles[0];
    if (defaultStyle && layer.style?.href) layer = { ...layer, style: { href: defaultStyle.url } };

    if (attributes.length && layer.source.type !== 'cog') layer = { ...layer, popup: { attributes } };

    out.push({ key: `${collection.id}:${spec.id}`, title: layer.title ?? spec.title, layer, delivery, styles, collection });
  }

  // A collection whose only drawable thing is a tile-service raster.
  if (!out.some((c) => c.layer)) {
    const viaService = await rasterCandidate(collection, match, attributes);
    if (viaService && !out.some((c) => c.key === viaService.key)) out.unshift(viaService);
  }
  return out;
}

function assetKeyOf(spec: LayerSpec): string | undefined {
  const parts = spec.id.split(':');
  return parts.length > 1 ? parts[parts.length - 1] : undefined;
}

/** The tile service's raster branch: a Zarr/COG mosaic as raster TileJSON. */
async function rasterCandidate(
  collection: CatalogCollection,
  match: TileServiceMatch | null,
  _attributes: string[],
): Promise<CandidateLayer | null> {
  const raster = match?.rasters?.[0];
  if (!raster?.tilejson_url) return null;
  const preset = raster.presets?.[0] ?? 'natural';
  const href = withPreset(raster.tilejson_url, preset);
  const bbox = boundsAsWgs84(raster.bounds);
  return {
    key: `${collection.id}:raster:${raster.id}`,
    title: raster.title ?? collection.title,
    delivery: 'tile-service',
    styles: [],
    ...(raster.presets ? { presets: raster.presets } : {}),
    collection,
    layer: {
      id: `${collection.id}-${preset}`,
      title: raster.title ?? collection.title,
      source: { type: 'tilejson', href, data_type: 'raster' },
      provenance: { href: collection.url, type: 'application/json' },
      ...(bbox ? { bbox } : {}),
      ...(typeof collection.doc['attribution'] === 'string' ? { attribution: collection.doc['attribution'] } : {}),
    },
  };
}

/** Swap a candidate's raster preset, for the UI's preset picker. */
export function withRasterPreset(candidate: CandidateLayer, preset: string): CandidateLayer {
  if (!candidate.layer || !candidate.presets) return candidate;
  const href = candidate.layer.source.href as string;
  const next = href.replace(/\/(?:[^/]+)\/tilejson\.json$/, `/${preset}/tilejson.json`);
  return {
    ...candidate,
    layer: { ...candidate.layer, id: `${candidate.collection.id}-${preset}`, source: { ...candidate.layer.source, href: next } as Layer['source'] },
  };
}

export { service as tileService };
