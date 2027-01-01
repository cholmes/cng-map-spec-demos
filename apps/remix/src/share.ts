// Three ways out of the app, all of them absolutized first.
//
// The spec: "A document shared without a retrieval URL (a local file, a
// document packed into a link) has no base: such documents MUST use absolute
// references, and editors MUST absolutize when exporting or sharing them."

import { absolutizeMap, declareExtensions, localWarning, MAP_SUFFIX, normalizeMapDocument, withoutDataThumbnail, withoutLocalLayers, type MapDocument } from '@cng-map-remix/map-doc';

export interface ShareResult {
  url: string;
  /** How long the URL is, so a UI can warn before a browser truncates it. */
  length: number;
  warning?: string;
}

/**
 * The document as it leaves this client: absolute, local layers resolved, and
 * never carrying a data-URI thumbnail — "clients ... SHOULD NOT include one
 * in a document meant to be shared as text". A URL thumbnail passes through.
 */
export function exportable(doc: MapDocument, retrievedFrom?: string): { doc: MapDocument; warning?: string } {
  // absolutizeMap returns a fresh clone, so the legacy-alias rewrite (never
  // export extent.minzoom/maxzoom or popup.trigger) cannot touch the session.
  const absolute = normalizeMapDocument(absolutizeMap(doc, retrievedFrom));
  const all = [...(absolute.basemap ? [absolute.basemap] : []), ...(absolute.layers ?? [])];
  const warning = localWarning(all);
  // Exporter conformance: "list the official extensions it used in
  // `extensions`" — detected from the fields, other entries preserved.
  const out = declareExtensions(withoutDataThumbnail(withoutLocalLayers(absolute)));
  return { doc: out, ...(warning ? { warning } : {}) };
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function dataUriToBlob(uri: string): Blob | undefined {
  const comma = uri.indexOf(',');
  if (!uri.startsWith('data:') || comma < 0) return undefined;
  const header = uri.slice(5, comma);
  const type = header.split(';')[0] || 'application/octet-stream';
  try {
    const bytes = header.includes('base64') ? Uint8Array.from(atob(uri.slice(comma + 1)), (c) => c.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(uri.slice(comma + 1)));
    return new Blob([bytes as BlobPart], { type });
  } catch {
    return undefined;
  }
}

/** The sidecar filename the spec's convention names: `<id>.thumbnail.webp`. */
export const sidecarName = (doc: MapDocument): string => `${String(doc.id ?? 'map')}.thumbnail.webp`;

/**
 * Download the document, and — when a stored preview is passed — the preview
 * beside it as `<id>.thumbnail.webp`, with the downloaded copy's `thumbnail`
 * set to that relative filename (the spec's sidecar convention). The in-app
 * document is not touched.
 *
 * The relative reference is the spec's explicit carve-out from "absolutize
 * when exporting": "An exporter MAY leave `thumbnail` relative when it writes
 * the image beside the document as part of the same act … saved or downloaded
 * together" — which is exactly what happens here, after `exportable` has
 * absolutized everything else.
 */
export function download(doc: MapDocument, retrievedFrom?: string, preview?: string): string | undefined {
  const { doc: out, warning } = exportable(doc, retrievedFrom);
  const sidecar = preview ? dataUriToBlob(preview) : undefined;
  if (sidecar) out.thumbnail = sidecarName(out);
  saveBlob(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }), `${String(out.id ?? 'map')}${MAP_SUFFIX}`);
  if (sidecar) saveBlob(sidecar, sidecarName(out));
  return warning;
}

// --- hash packing ----------------------------------------------------------

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(bytes: Uint8Array): Promise<string> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

/** The whole document packed into the URL fragment, gzipped and base64url'd. */
export async function packToHash(doc: MapDocument, retrievedFrom?: string): Promise<ShareResult> {
  const { doc: out, warning } = exportable(doc, retrievedFrom);
  const packed = toBase64Url(await gzip(JSON.stringify(out)));
  const url = `${location.origin}${location.pathname}#doc=${packed}`;
  return {
    url,
    length: url.length,
    ...(warning ? { warning } : {}),
    ...(url.length > 8000 && !warning ? { warning: 'This link is very long; some browsers and chat apps truncate past about 8,000 characters. A ?map= link to a hosted document is sturdier.' } : {}),
  };
}

export async function unpackFromHash(packed: string): Promise<string> {
  return gunzip(fromBase64Url(packed));
}

/** A `?map=<url>` link, for a document that is already hosted somewhere. */
export function mapUrlLink(href: string): ShareResult {
  const url = `${location.origin}${location.pathname}?map=${encodeURIComponent(href)}`;
  return { url, length: url.length };
}

export interface RouteState {
  /** `?map=<url>` */
  mapUrl?: string;
  /** `#doc=<packed>` */
  packed?: string;
  /** `#map=<id>` — a stored map. */
  storedId?: string;
}

export function readRoute(): RouteState {
  const search = new URLSearchParams(location.search);
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  return {
    ...(search.get('map') ? { mapUrl: search.get('map') as string } : {}),
    ...(hash.get('doc') ? { packed: hash.get('doc') as string } : {}),
    ...(hash.get('map') ? { storedId: hash.get('map') as string } : {}),
  };
}

export function setRoute(state: RouteState, replace = false): void {
  const url = new URL(location.href);
  url.search = state.mapUrl ? `?map=${encodeURIComponent(state.mapUrl)}` : '';
  url.hash = state.packed ? `#doc=${state.packed}` : state.storedId ? `#map=${state.storedId}` : '';
  if (replace) history.replaceState(null, '', url.toString());
  else history.pushState(null, '', url.toString());
}
