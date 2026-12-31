// OGC API — Tiles, as the spec's `ogc-tiles` subsection reads it.
//
// "`href` is the tileset resource, and the template lives in its links:
// clients MUST read the **templated `item` link** — the first `item` link
// whose `href` carries `{tileMatrix}`/`{tileRow}`/`{tileCol}` (or the XYZ
// spelling) — and MUST NOT guess a path from `href`."

const hasAll = (href: string, names: string[]): boolean => names.every((n) => new RegExp(`\\{${n}\\}`, 'i').test(href));

/**
 * The templated `item` link's `href`, rewritten to MapLibre's `{z}`/`{x}`/`{y}`,
 * or `null` when the tileset offers none. An `item` link whose `href` carries
 * no template variables is a link to a tile, not the template, and is passed over.
 */
export function ogcTilesTemplate(tileset: Record<string, unknown>): string | null {
  const links = Array.isArray(tileset['links']) ? (tileset['links'] as Record<string, unknown>[]) : [];
  for (const link of links) {
    if (!link || link['rel'] !== 'item' || typeof link['href'] !== 'string') continue;
    const href = link['href'] as string;
    const tms = hasAll(href, ['tileMatrix', 'tileRow', 'tileCol']);
    const xyz = hasAll(href, ['z', 'x', 'y']);
    if (!tms && !xyz) continue;
    return href
      .replace(/\{tileMatrix\}/gi, '{z}')
      .replace(/\{tileRow\}/gi, '{y}')
      .replace(/\{tileCol\}/gi, '{x}');
  }
  return null;
}

/**
 * Whether rewriting `{tileMatrix}/{tileRow}/{tileCol}` to `{z}/{y}/{x}` and
 * handing the result to an XYZ reader is valid: "only for WebMercatorQuad-like
 * matrix sets — those whose matrix ids are the zoom level and whose rows run
 * north to south. For any other `tile_matrix_set`, a client without a real
 * tile-matrix-set implementation MAY report the layer skipped naming the
 * matrix set, which is the conforming answer rather than drawing tiles in the
 * wrong places."
 *
 * Accepts the set's name or its registry URI; `undefined` is the spec default,
 * `"WebMercatorQuad"`.
 */
export function isWebMercatorQuadLike(tileMatrixSet: string | undefined): boolean {
  const name = (tileMatrixSet ?? 'WebMercatorQuad').toLowerCase();
  return name.includes('webmercatorquad') || name.includes('googlemapscompatible');
}
