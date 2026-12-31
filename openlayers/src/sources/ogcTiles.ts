import TileLayer from 'ol/layer/Tile.js';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import OGCMapTile from 'ol/source/OGCMapTile.js';
import OGCVectorTile from 'ol/source/OGCVectorTile.js';
import MVT from 'ol/format/MVT.js';
import type { OgcTilesSource } from '../types.js';
import { SourceBuildError, type SourceBuildResult } from './common.js';

/** One link of an OGC API — Tiles tileset resource, as far as we read it. */
export interface TilesetLink {
  rel?: string;
  href?: string;
  templated?: boolean;
  type?: string;
  title?: string;
}

/** The tileset resource's own fields, as far as we read them. */
export interface TilesetDoc {
  dataType?: string;
  tileMatrixSetId?: string;
  tileMatrixSetURI?: string;
  links?: TilesetLink[];
}

/**
 * The tile matrix sets this client will draw: the spec's
 * "WebMercatorQuad-like" family — "those whose matrix ids are the zoom
 * level and whose rows run north to south" — in the Web Mercator CRS an
 * ordinary OL view already uses. `GoogleMapsCompatible` is
 * WebMercatorQuad under its older WMTS name.
 *
 * Deliberately absent: `WorldCRS84Quad`, `WorldMercatorWGS84Quad` and
 * their kin. Their matrix ids *are* zoom numbers, which is exactly the
 * trap — rewritten to `{z}/{y}/{x}` they produce requests that succeed
 * and land the tiles in the wrong places.
 */
const WEB_MERCATOR_QUAD_IDS = new Set(['webmercatorquad']);

/** Is `id` a tile matrix set this client may treat as WebMercatorQuad? */
export function isWebMercatorQuadLike(id: string | undefined): boolean {
  if (!id) return false;
  const bare = id.split('/').pop()!.toLowerCase();
  return WEB_MERCATOR_QUAD_IDS.has(bare) || bare.startsWith('googlemapscompatible');
}

/**
 * Does a link's `href` carry a tile template? Either the OGC spelling
 * (`{tileMatrix}`/`{tileRow}`/`{tileCol}`, which OGC writes lowerCamel and
 * WMTS-era services write `{TileMatrix}`…) or the XYZ spelling.
 */
function isTemplatedHref(href: string | undefined): boolean {
  if (!href) return false;
  const lower = href.toLowerCase();
  const ogc = lower.includes('{tilematrix}') && lower.includes('{tilerow}') && lower.includes('{tilecol}');
  const xyz = lower.includes('{z}') && lower.includes('{y}') && lower.includes('{x}');
  return ogc || xyz;
}

/**
 * The templated `item` link of a tileset resource: "the **first** `item`
 * link whose `href` carries `{tileMatrix}`/`{tileRow}`/`{tileCol}` (or the
 * XYZ spelling)". Selection is **by relation** — never by position, and
 * never by guessing a path from `href`. 0.1.0 named no relation and the
 * one implementation that tried picked `item` by inspection.
 */
export function templatedItemLink(links: TilesetLink[] | undefined): TilesetLink | undefined {
  return (links ?? []).find((link) => link.rel === 'item' && isTemplatedHref(link.href));
}

/** The tile matrix set a tileset resource names, in whichever field it names it. */
export function tilesetMatrixSetId(tileset: TilesetDoc, declared?: string): string | undefined {
  if (tileset.tileMatrixSetId) return tileset.tileMatrixSetId;
  if (tileset.tileMatrixSetURI) return tileset.tileMatrixSetURI.split('/').pop();
  return declared;
}

/**
 * `ogc-tiles` source: `href` is "the tileset resource" (the OGC API —
 * Tiles JSON describing one tile matrix set for one collection/dataset)
 * and **the template lives in its links** — a client "MUST read the
 * templated `item` link … and MUST NOT guess a path from `href`". So we
 * read the tileset resource ourselves and settle three things before a
 * tile is ever requested:
 *
 * 1. There **is** a templated `item` link, found by its relation. Where
 *    there is none, nothing legal can be built from `href` alone and the
 *    conforming answer is to report the layer
 *    [`skipped`](#layer-status) rather than invent a path.
 * 2. The tile matrix set is WebMercatorQuad-like. Rewriting
 *    `{tileMatrix}/{tileRow}/{tileCol}` to `{z}/{y}/{x}` "is valid **only**
 *    for WebMercatorQuad-like matrix sets"; for any other this client
 *    takes the spec's MAY and reports the layer `skipped` **naming the
 *    matrix set**, "which is the conforming answer rather than drawing
 *    tiles in the wrong places".
 * 3. The `data_type` **Precedence** rule — the service's own answer wins
 *    over the declaration ("an OGC tileset's media type") — so the
 *    tileset's `dataType` (`"vector"` or `"map"`, OGC API — Tiles' own
 *    spelling) decides and a mismatch with the document is warned about.
 *
 * Those settled, OL's `OGCMapTile`/`OGCVectorTile` get the same tileset
 * URL: they re-read this JSON, select the `item` link by relation exactly
 * as above, and self-configure tile grid, extent and media type from it.
 * The duplicate conditional GET buys the two reports above, which OL has
 * no way to make on our behalf — without them a non-WebMercatorQuad
 * tileset draws nothing (or draws wrong) and says nothing.
 */
export async function buildOgcTilesSource(source: OgcTilesSource): Promise<SourceBuildResult> {
  const warnings: string[] = [];

  let tileset: TilesetDoc;
  try {
    const res = await fetch(source.href);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    tileset = (await res.json()) as TilesetDoc;
  } catch (err) {
    // The template lives only in the links, so an unreadable tileset
    // resource leaves nothing legal to build from: "attempted and did not
    // load" — `failed`, not `skipped`.
    throw new SourceBuildError(
      `ogc-tiles: could not read the tileset resource at ${source.href} (${(err as Error).message}); its templated "item" link is the only legal source of a tile URL and this client must not guess a path from the href.`,
    );
  }

  if (!templatedItemLink(tileset.links)) {
    const rels = (tileset.links ?? []).map((l) => l.rel ?? '(no rel)').join(', ') || 'none';
    throw new SourceBuildError(
      `ogc-tiles: the tileset resource at ${source.href} has no templated "item" link (link relations present: ${rels}); the tile template must come from that link rather than be guessed from the href, so the layer is skipped.`,
      'skipped',
    );
  }

  const matrixSet = tilesetMatrixSetId(tileset, source.tile_matrix_set);
  if (!isWebMercatorQuadLike(matrixSet)) {
    throw new SourceBuildError(
      `ogc-tiles: tile matrix set "${matrixSet ?? 'unnamed'}" is not WebMercatorQuad-like and this client has no general tile-matrix-set implementation; drawing its tiles as {z}/{y}/{x} would put them in the wrong places, so the layer is skipped instead.`,
      'skipped',
    );
  }

  let reportedType: 'vector' | 'raster' | undefined;
  if (tileset.dataType === 'vector') reportedType = 'vector';
  else if (tileset.dataType === 'map') reportedType = 'raster';

  if (reportedType && source.data_type && source.data_type !== reportedType) {
    warnings.push(
      `ogc-tiles: approximated — the document declares data_type "${source.data_type}" but the tileset at ${source.href} reports dataType "${reportedType === 'vector' ? 'vector' : 'map'}"; the service's own metadata wins, so it is rendered as "${reportedType}" and the document is wrong.`,
    );
  }
  const dataType = reportedType ?? source.data_type ?? 'vector';

  if (dataType === 'raster') {
    const ogcSource = new OGCMapTile({ url: source.href, crossOrigin: 'anonymous' });
    const layer = new TileLayer({ source: ogcSource });
    return { layer, isData: false, warnings };
  }

  const ogcSource = new OGCVectorTile({ url: source.href, format: new MVT() });
  const layer = new VectorTileLayer({ source: ogcSource, declutter: true });
  return { layer, isData: true, warnings };
}
