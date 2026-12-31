// A `wmts` source's tile template.
//
// `wmts` is the spec's one acknowledged exception to "no capabilities
// document, and no second specification to implement": "A WMTS layer name,
// style and matrix set are not enough to build a tile URL, so `href` is the
// GetCapabilities URL and a client must fetch and parse it."
//
// "The way out is `template`: a RESTful tile URL template … that makes the
// capabilities fetch unnecessary. … A client with a `template` SHOULD use it
// and skip the capabilities document; a client without one MUST fetch
// capabilities or report the layer skipped."
//
// Turning that template into MapLibre's `{z}/{x}/{y}` is spec work with no
// renderer in it, so it lives here and is tested here.

import type { Source } from './types.ts';

/** `image/jpeg` and friends, as the file extension a RESTful template wants. */
const FORMAT_EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/tiff': 'tif',
  'image/avif': 'avif',
};

/**
 * A `wmts` source's tile template, or `null` where the source carries none.
 *
 * `null` is not a failure to work around: nothing is guessed from `layer`,
 * `style` and `tile_matrix_set`, because 0.1.0 left `href` undefined and
 * "implementations variously appended SERVICE=WMTS&REQUEST=GetCapabilities,
 * assumed a tile template, or skipped the type entirely" — and a fabricated
 * KVP URL whose TILEMATRIX ids are the zoom numbers is wrong on every service
 * that names them `EPSG:3857:7` or `07`. A client that will not fetch
 * capabilities reports the layer `skipped` instead.
 *
 * `{TileMatrix}`/`{TileRow}`/`{TileCol}` become MapLibre's `{z}`/`{y}`/`{x}`;
 * any other placeholder is filled from `dimensions` (matched case-blind, as
 * WMTS dimension names are), plus `format`, `style`, `layer` and
 * `tile_matrix_set` from their own fields.
 */
export function wmtsTileTemplate(source: Source): string | null {
  const template = source['template'];
  if (typeof template !== 'string' || template === '') return null;
  const dimensions = new Map(
    Object.entries((source['dimensions'] as Record<string, unknown>) ?? {}).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
  const format = typeof source['format'] === 'string' ? source['format'] : undefined;
  return template
    .replace(/\{TileMatrix\}/gi, '{z}')
    .replace(/\{TileRow\}/gi, '{y}')
    .replace(/\{TileCol\}/gi, '{x}')
    .replace(/\{([^{}]+)\}/g, (whole, name: string) => {
      const key = name.toLowerCase();
      if (key === 'z' || key === 'x' || key === 'y') return whole;
      if (key === 'format') return format ? (FORMAT_EXTENSION[format] ?? format) : 'png';
      if (key === 'style') return (source['style'] as string) ?? 'default';
      if (key === 'tilematrixset') return (source['tile_matrix_set'] as string) ?? 'WebMercatorQuad';
      if (key === 'layer') return (source['layer'] as string) ?? whole;
      return dimensions.get(key) ?? whole;
    });
}

