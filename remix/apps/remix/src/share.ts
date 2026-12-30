// Three ways out of the app, all of them absolutized first.
//
// The spec: "A document shared without a retrieval URL (a local file, a
// document packed into a link) has no base: such documents MUST use absolute
// references, and editors MUST absolutize when exporting or sharing them."

import { absolutizeMap, localWarning, MAP_SUFFIX, withoutLocalLayers, type MapDocument } from '@cng-map-remix/map-doc';

export interface ShareResult {
  url: string;
  /** How long the URL is, so a UI can warn before a browser truncates it. */
  length: number;
  warning?: string;
}

/** The document as it leaves this client: absolute, local layers resolved. */
export function exportable(doc: MapDocument, retrievedFrom?: string): { doc: MapDocument; warning?: string } {
  const absolute = absolutizeMap(doc, retrievedFrom);
  const all = [...(absolute.basemap ? [absolute.basemap] : []), ...(absolute.layers ?? [])];
  const warning = localWarning(all);
  return { doc: withoutLocalLayers(absolute), ...(warning ? { warning } : {}) };
}

export function download(doc: MapDocument, retrievedFrom?: string): string | undefined {
  const { doc: out, warning } = exportable(doc, retrievedFrom);
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${String(out.id ?? 'map')}${MAP_SUFFIX}`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
