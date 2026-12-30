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

/** Resolve `href` against `base`, passing it through unchanged if absolute or base is missing. */
export function resolveHref(href: string | undefined, base: string | undefined): string | undefined {
  if (!href) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href; // already absolute (has a scheme)
  if (!base) return href; // no base: spec says such documents MUST use absolute refs; best effort passthrough
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}
