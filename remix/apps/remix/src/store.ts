// Where maps live between visits: localStorage, plus the bundled samples.
//
// The gallery is the product's front door, so "my maps" and "the samples" are
// the same kind of thing — a map document with an id. A sample opened and
// edited is saved as a copy, never over the sample.

import { absolutizeMap, extractDataThumbnail, isDataThumbnail, isSuspectThumbnail, normalizeMapDocument, openThumbnailStore, parseMapDocument, type MapDocument } from '@cng-map-remix/map-doc';
import { SAMPLES, SAMPLE_IDS } from './samples.ts';
import { SAMPLE_THUMBNAILS } from './sample-thumbnails.ts';

/**
 * Captured previews, keyed by map id. They live here, in the app's own
 * storage, never in the document: a data-URI thumbnail bloats the document,
 * ruins diffs, and pushes a packed #doc= link past safe URL lengths.
 */
export const thumbnails = openThumbnailStore();

/** The stored preview for a map id, falling back to the bundled sample shots. */
export const previewOf = (id: string): Promise<string | undefined> =>
  thumbnails
    .get(id)
    .then((stored) => stored ?? SAMPLE_THUMBNAILS[id])
    .catch(() => SAMPLE_THUMBNAILS[id]);

const KEY = 'cng-map-remix/maps/v1';
const BASEMAP_KEY = 'cng-map-remix/custom-basemaps/v1';
const SETTINGS_KEY = 'cng-map-remix/settings/v1';

export interface StoredMap {
  id: string;
  doc: MapDocument;
  savedAt: string;
  /** Where it came from, if it was opened from a URL. */
  retrievedFrom?: string;
}

export interface GalleryEntry {
  id: string;
  title: string;
  description?: string;
  updated?: string;
  layerCount: number;
  origin: 'sample' | 'saved';
  derivedFrom?: string;
  doc: MapDocument;
  retrievedFrom?: string;
}

function readAll(): StoredMap[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredMap[]) : [];
  } catch {
    return [];
  }
}

function writeAll(maps: StoredMap[]): void {
  localStorage.setItem(KEY, JSON.stringify(maps));
}

export function saveMap(doc: MapDocument, retrievedFrom?: string): StoredMap {
  // Belt-and-braces: never write a legacy spelling, whatever path a doc took in.
  normalizeMapDocument(doc);
  const id = (doc.id as string) || `map-${Math.random().toString(36).slice(2, 10)}`;
  doc.id = id;
  doc.updated = new Date().toISOString();
  // Documents never keep a data-URI thumbnail: a real one moves into the
  // thumbnail store (migrating maps saved when the picture lived inline), a
  // suspect one — a failed capture — is dropped. A URL thumbnail stays.
  if (isDataThumbnail(doc.thumbnail)) {
    if (!isSuspectThumbnail(doc.thumbnail)) void thumbnails.put(id, doc.thumbnail as string);
    delete doc.thumbnail;
  }
  const maps = readAll().filter((m) => m.id !== id);
  const entry: StoredMap = { id, doc, savedAt: doc.updated, ...(retrievedFrom ? { retrievedFrom } : {}) };
  maps.unshift(entry);
  writeAll(maps);
  return entry;
}

export function deleteMap(id: string): void {
  writeAll(readAll().filter((m) => m.id !== id));
  void thumbnails.remove(id);
}

/**
 * One-time migration of maps saved when the capture lived in the document:
 * each data-URI thumbnail moves into the thumbnail store (suspect ones are
 * dropped, not migrated) and the field comes off the document. Idempotent —
 * after the first run there is nothing left to move.
 */
export async function migrateThumbnails(): Promise<void> {
  const maps = readAll();
  let changed = false;
  for (const stored of maps) {
    const { doc, extracted } = extractDataThumbnail(stored.doc);
    if (doc === stored.doc) continue;
    if (extracted) await thumbnails.put(stored.id, extracted);
    stored.doc = doc;
    changed = true;
  }
  if (changed) writeAll(maps);
}

export function loadMap(id: string): StoredMap | undefined {
  // Normalized at ingress: a map saved by an older build (or an older sample)
  // may still spell extent.minzoom/maxzoom or popup.trigger; the aliases are
  // read here so nothing downstream ever writes them back.
  const saved = readAll().find((m) => m.id === id);
  if (saved) {
    normalizeMapDocument(saved.doc);
    return saved;
  }
  const sample = SAMPLES.find((s) => s.id === id);
  if (!sample) return undefined;
  // Through the same door as a document opened by URL, file or link: the
  // bundled samples used to be handed straight to the engine, so a validator
  // rule they broke (a `view` with only a `bbox`, once) went unnoticed until
  // someone opened the same map from the spec repo.
  const { doc } = parseMapDocument(JSON.stringify(sample));
  return { id, doc, savedAt: sample.updated ?? '' };
}

const derivedFromOf = (doc: MapDocument): string | undefined =>
  (Array.isArray(doc.links) ? doc.links : []).find((l) => l.rel === 'derived_from')?.href;

export function gallery(): GalleryEntry[] {
  const saved = readAll().map<GalleryEntry>((m) => ({
    id: m.id,
    title: m.doc.title,
    ...(m.doc.description ? { description: m.doc.description } : {}),
    ...(m.doc.updated ? { updated: m.doc.updated } : {}),
    layerCount: Array.isArray(m.doc.layers) ? m.doc.layers.length : 0,
    origin: 'saved',
    ...(derivedFromOf(m.doc) ? { derivedFrom: derivedFromOf(m.doc) as string } : {}),
    doc: m.doc,
    ...(m.retrievedFrom ? { retrievedFrom: m.retrievedFrom } : {}),
  }));
  const samples = SAMPLES.filter((s) => !saved.some((m) => m.id === s.id)).map<GalleryEntry>((doc) => ({
    id: doc.id as string,
    title: doc.title,
    ...(doc.description ? { description: doc.description } : {}),
    ...(doc.updated ? { updated: doc.updated } : {}),
    layerCount: Array.isArray(doc.layers) ? doc.layers.length : 0,
    origin: 'sample',
    doc,
  }));
  return [...saved, ...samples];
}

export const isSample = (id: string): boolean => SAMPLE_IDS.has(id);

/** Fetch a map document from a URL, absolutized against where it came from. */
export async function fetchMap(url: string): Promise<{ doc: MapDocument; retrievedFrom: string; warnings: string[] }> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
  const { doc, warnings } = parseMapDocument(await response.text());
  return { doc: absolutizeMap(doc, url), retrievedFrom: url, warnings: warnings.map((w) => `${w.path}: ${w.message}`) };
}

// --- custom basemaps -------------------------------------------------------

export interface StoredBasemap {
  key: string;
  label: string;
  tone: 'light' | 'dark' | 'satellite' | 'none';
  layer: MapDocument['basemap'];
}

export function customBasemaps(): StoredBasemap[] {
  try {
    const raw = localStorage.getItem(BASEMAP_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? (parsed as StoredBasemap[]) : [];
  } catch {
    return [];
  }
}

export function addCustomBasemap(entry: StoredBasemap): void {
  const all = customBasemaps().filter((b) => b.key !== entry.key);
  all.unshift(entry);
  localStorage.setItem(BASEMAP_KEY, JSON.stringify(all));
}

export function removeCustomBasemap(key: string): void {
  localStorage.setItem(BASEMAP_KEY, JSON.stringify(customBasemaps().filter((b) => b.key !== key)));
}

// --- settings --------------------------------------------------------------

export interface Settings {
  /** The gazetteer index @cngeo/geocoder-core reads for find-a-place. */
  gazetteerUrl?: string;
  /** Whether to prefer tiles.portolan-sdi.org when a catalog is hosted there. */
  preferTileService: boolean;
}

export function settings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<Settings>) : {};
    return { preferTileService: parsed.preferTileService !== false, ...(parsed.gazetteerUrl ? { gazetteerUrl: parsed.gazetteerUrl } : {}) };
  } catch {
    return { preferTileService: true };
  }
}

export function saveSettings(next: Settings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
}
