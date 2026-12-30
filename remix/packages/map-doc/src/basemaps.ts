// The basemap choices the app offers, as Layer Objects.
//
// The basemap "uses the same Layer shape", so a basemap entry is just a Layer
// with an `id`, a `title` and a `source` — which is what makes "add your own"
// work with no extra model: a style URL, a PMTiles archive, an XYZ template or
// a WMTS layer all become the same thing the document already holds.

import type { Layer, Source } from './types.ts';

export interface BasemapChoice {
  key: string;
  label: string;
  /** A one-line hint for the picker. */
  note?: string;
  /** Dark-ish basemaps get a dark swatch in the picker. */
  tone: 'light' | 'dark' | 'satellite' | 'none';
  /** `undefined` means "no basemap". */
  layer?: Layer;
}

const PORTOLAN_STYLES = 'https://tiles.portolan-sdi.org/basemaps/styles';

const styleBasemap = (key: string, label: string, tone: BasemapChoice['tone'], file: string, note?: string): BasemapChoice => ({
  key,
  label,
  tone,
  ...(note ? { note } : {}),
  layer: {
    id: 'basemap',
    title: label,
    source: { type: 'maplibre-style', href: `${PORTOLAN_STYLES}/${file}.json` },
    attribution: '© OpenStreetMap contributors · Protomaps · Portolan',
  },
});

/**
 * The default list: the Portolan tile service's own basemaps, plus two
 * outsiders so a reader can see that the document is not tied to one host.
 */
export const BASEMAP_CHOICES: BasemapChoice[] = [
  styleBasemap('portolan-light', 'Portolan Light', 'light', 'portolan-light', 'The default: quiet, label-rich'),
  styleBasemap('portolan-dark', 'Portolan Dark', 'dark', 'portolan-dark'),
  styleBasemap('portolan-paper', 'Portolan Paper', 'light', 'portolan-paper', 'Muted, for print-like maps'),
  styleBasemap('portolan-hybrid', 'Portolan Hybrid', 'satellite', 'portolan-hybrid', 'Imagery with labels'),
  {
    key: 'openfreemap-liberty',
    label: 'OpenFreeMap Liberty',
    tone: 'light',
    note: 'Outside the tile service',
    layer: {
      id: 'basemap',
      title: 'OpenFreeMap Liberty',
      source: { type: 'maplibre-style', href: 'https://tiles.openfreemap.org/styles/liberty' },
      attribution: '© OpenStreetMap contributors · OpenFreeMap',
    },
  },
  {
    key: 'osm-raster',
    label: 'OpenStreetMap (raster)',
    tone: 'light',
    note: 'Plain XYZ tiles, no vector style',
    layer: {
      id: 'basemap',
      title: 'OpenStreetMap',
      source: { type: 'xyz', href: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', format: 'png', max_tile_zoom: 19 },
      attribution: '© OpenStreetMap contributors',
    },
  },
  { key: 'none', label: 'No basemap', tone: 'none', note: 'An empty world' },
];

export const DEFAULT_BASEMAP_KEY = 'portolan-light';

export function basemapChoice(key: string): BasemapChoice | undefined {
  return BASEMAP_CHOICES.find((c) => c.key === key);
}

/** Which choice a document's basemap corresponds to, by source href. */
export function matchBasemap(layer: Layer | undefined): string {
  if (!layer) return 'none';
  const href = layer.source.href;
  const found = BASEMAP_CHOICES.find((c) => c.layer?.source.href === href);
  return found?.key ?? 'custom';
}

export type CustomBasemapKind = 'maplibre-style' | 'pmtiles' | 'xyz' | 'wmts';

export interface CustomBasemapInput {
  kind: CustomBasemapKind;
  href: string;
  title?: string;
  attribution?: string;
  /** WMTS only. */
  layer?: string;
  style?: string;
  tileMatrixSet?: string;
}

/** Turn an "add your own basemap" form into a basemap Layer Object. */
export function customBasemap(input: CustomBasemapInput): { ok: true; layer: Layer } | { ok: false; reason: string } {
  const href = input.href.trim();
  if (!/^https?:\/\//i.test(href)) return { ok: false, reason: 'the URL must be absolute http(s)' };
  const title = input.title?.trim() || hostOf(href);
  const common = { id: 'basemap', title, ...(input.attribution ? { attribution: input.attribution } : {}) };
  switch (input.kind) {
    case 'maplibre-style':
      return { ok: true, layer: { ...common, source: { type: 'maplibre-style', href } } };
    case 'pmtiles':
      return { ok: true, layer: { ...common, source: { type: 'pmtiles', href, data_type: 'raster' } } };
    case 'xyz': {
      if (!/\{z\}/.test(href) || !/\{x\}/.test(href) || !/\{y\}/.test(href)) {
        return { ok: false, reason: 'an XYZ basemap needs a {z}/{x}/{y} template' };
      }
      const source: Source = { type: 'xyz', href, format: 'png' };
      if (/\{s\}/.test(href)) (source as Record<string, unknown>)['servers'] = ['a', 'b', 'c'];
      return { ok: true, layer: { ...common, source } };
    }
    case 'wmts': {
      if (!input.layer?.trim()) return { ok: false, reason: 'a WMTS basemap needs a layer name' };
      return {
        ok: true,
        layer: {
          ...common,
          source: {
            type: 'wmts',
            href,
            layer: input.layer.trim(),
            ...(input.style ? { style: input.style } : {}),
            tile_matrix_set: input.tileMatrixSet?.trim() || 'WebMercatorQuad',
          },
        },
      };
    }
    default:
      return { ok: false, reason: 'unknown basemap kind' };
  }
}

function hostOf(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return 'Custom basemap';
  }
}
