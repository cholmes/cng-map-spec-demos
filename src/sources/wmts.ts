import TileLayer from 'ol/layer/Tile.js';
import XYZ from 'ol/source/XYZ.js';
import WMTS, { optionsFromCapabilities } from 'ol/source/WMTS.js';
import WMTSCapabilities from 'ol/format/WMTSCapabilities.js';
import type { WmtsSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';
import { warn } from './common.js';
import { resolveHref } from '../resolve.js';

/**
 * Turn a RESTful WMTS `template` into an XYZ-shaped one: the three
 * standard placeholders map directly onto OL's XYZ tokens
 * (`{TileMatrix}` is the zoom, `{TileRow}` the y, `{TileCol}` the x),
 * and any other placeholder is filled from `dimensions` where the
 * document supplies a value for it. Case-insensitive, because services
 * spell these in several cases in the wild.
 */
export function wmtsTemplateToXyz(
  template: string,
  source: WmtsSource,
): { url: string; unresolved: string[] } {
  let url = template
    .replace(/\{TileMatrix\}/gi, '{z}')
    .replace(/\{TileRow\}/gi, '{y}')
    .replace(/\{TileCol\}/gi, '{x}');

  const substitutions: Record<string, unknown> = {
    ...(source.dimensions ?? {}),
    TileMatrixSet: source.tile_matrix_set,
    Layer: source.layer,
    Style: source.style ?? 'default',
    Format: source.format,
  };
  for (const [key, value] of Object.entries(substitutions)) {
    if (value === undefined || value === null) continue;
    url = url.replace(new RegExp(`\\{${key}\\}`, 'gi'), String(value));
  }

  const unresolved = [...url.matchAll(/\{([^}]+)\}/g)]
    .map((m) => m[1])
    .filter((name) => !/^(?:z|x|y|-y)$/i.test(name));
  return { url, unresolved };
}

/**
 * `wmts` source -> `ol/source/WMTS`, built from the service's
 * GetCapabilities document (OL has no RESTful-only constructor that infers
 * a tile matrix set without it, so we fetch capabilities — appending
 * `?SERVICE=WMTS&REQUEST=GetCapabilities` when `href` doesn't already look
 * like a capabilities request). `tile_matrix_set` picks the matrix set when
 * the layer advertises more than one; `style` selects the WMTS "style" (a
 * server-side named rendering, unrelated to this spec's MapLibre `style`
 * object, which the spec forbids here).
 *
 * **`template` skips all of that.** "A client with a `template` SHOULD use
 * it and skip the capabilities document" — so a RESTful template is turned
 * into an XYZ template and handed to `ol/source/XYZ` directly, saving the
 * capabilities round trip and the XML parse. A relative template is
 * resolved against the document's base URL with the braces restored (see
 * `resolveHref`: "the same applies to a `wmts` `template`"). We only fall
 * back to capabilities if the template still carries a placeholder we
 * cannot fill, since a URL with a literal `{Time}` in it fetches nothing.
 */
export async function buildWmtsSource(source: WmtsSource, ctx: SourceBuildContext): Promise<SourceBuildResult> {
  const warnings: string[] = [];

  if (source.template) {
    const resolvedTemplate = resolveHref(source.template, ctx.baseUrl)!;
    const { url, unresolved } = wmtsTemplateToXyz(resolvedTemplate, source);
    if (unresolved.length === 0) {
      const layer = new TileLayer({ source: new XYZ({ url, crossOrigin: 'anonymous' }) });
      return { layer, isData: false, warnings };
    }
    warn(
      warnings,
      `wmts: the "template" carries placeholder(s) this client cannot fill (${unresolved.map((u) => `{${u}}`).join(', ')}) — give them as "dimensions"; falling back to the GetCapabilities document.`,
    );
  }

  const capsUrl = /request=getcapabilities/i.test(source.href)
    ? source.href
    : `${source.href}${source.href.includes('?') ? '&' : '?'}SERVICE=WMTS&REQUEST=GetCapabilities`;

  const res = await fetch(capsUrl);
  if (!res.ok) {
    throw new Error(`wmts: could not fetch GetCapabilities at ${capsUrl} (${res.status})`);
  }
  const text = await res.text();
  const capabilities = new WMTSCapabilities().read(text);

  const options = optionsFromCapabilities(capabilities, {
    layer: source.layer,
    matrixSet: source.tile_matrix_set,
    style: source.style,
    format: source.format,
    projection: ctx.projection,
  });
  if (!options) {
    throw new Error(`wmts: layer "${source.layer}" not found in capabilities at ${capsUrl}`);
  }
  if (source.dimensions) {
    warn(warnings, `wmts layer: "dimensions" is not applied (OL WMTS dimension support requires per-request DIMENSIONS params not wired up here).`);
  }

  const wmtsSource = new WMTS({ ...options, crossOrigin: 'anonymous' });
  const layer = new TileLayer({ source: wmtsSource });
  return { layer, isData: false, warnings };
}
