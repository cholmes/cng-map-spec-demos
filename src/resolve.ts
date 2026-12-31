/**
 * Relative reference resolution, per spec General rules:
 * "Relative references ... resolve against the map's `self` link if
 * present, otherwise against the URL the document was retrieved from."
 */
import type { MapDocument } from './types.js';

/**
 * Compute the base URL to resolve relative references against.
 * @param doc The parsed map document.
 * @param retrievedFrom The URL the document was fetched from, if any.
 */
export function getBaseUrl(doc: MapDocument, retrievedFrom?: string): string | undefined {
  const selfLink = (doc.links ?? []).find((l) => l.rel === 'self');
  return selfLink?.href ?? retrievedFrom;
}

/**
 * Resolve `href` against `base`, passing it through unchanged if absolute
 * or base is missing.
 *
 * **URL templates are carved out.** An `xyz` `href` (or a `wmts`
 * `template`) containing `{z}`/`{x}/{y}`/`{s}` — or WMTS's
 * `{TileMatrix}`/`{TileRow}`/`{TileCol}` — is a template, not a URL: "If
 * it is relative, a client resolves it as a URL and then **restores the
 * braces** — percent-encoding them, as a URL parser will, breaks the
 * template." `new URL()` percent-encodes `{` and `}` as `%7B`/`%7D`
 * (either case, depending on the engine), so both are restored here.
 */
export function resolveHref(href: string | undefined, base: string | undefined): string | undefined {
  if (!href) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href; // already absolute (has a scheme)
  if (!base) return href; // no base: spec says such documents MUST use absolute refs; best effort passthrough
  try {
    return restoreTemplateBraces(new URL(href, base).toString());
  } catch {
    return href;
  }
}

/** Undo a URL parser's percent-encoding of template braces, case-insensitively. */
export function restoreTemplateBraces(url: string): string {
  return url.replace(/%7b/gi, '{').replace(/%7d/gi, '}');
}
