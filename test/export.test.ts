import { describe, expect, it } from 'vitest';

import {
  exportMapDocument,
  getCurrentView,
  parseMapDocument,
  serializeMapDocument,
  slugifyTitle,
  type CameraLike
} from '../src/export.js';
import type { MapDocument } from '../src/types.js';

const camera = (c: {
  lng: number;
  lat: number;
  zoom: number;
  bearing?: number;
  pitch?: number;
}): CameraLike => ({
  getCenter: () => ({ lng: c.lng, lat: c.lat }),
  getZoom: () => c.zoom,
  getBearing: () => c.bearing ?? 0,
  getPitch: () => c.pitch ?? 0
});

const doc = (extra: Partial<MapDocument> = {}): MapDocument =>
  ({
    map_version: '0.1.0',
    type: 'Map',
    title: 'T',
    layers: [
      { id: 'a', source: { type: 'geojson', href: 'https://example.com/a.json' } },
      { id: 'b', source: { type: 'geojson', href: 'https://example.com/b.json' }, visible: false }
    ],
    ...extra
  }) as MapDocument;

describe('getCurrentView', () => {
  it('rounds center to 6 decimals and zoom to 2, passing zoom through unconverted', () => {
    const v = getCurrentView(camera({ lng: -98.4999994999, lat: 39.5000004999, zoom: 4.126 }));
    expect(v).toEqual({ center: [-98.499999, 39.5], zoom: 4.13 });
  });

  it('omits bearing and pitch when zero', () => {
    const v = getCurrentView(camera({ lng: 0, lat: 0, zoom: 1 }));
    expect('bearing' in v).toBe(false);
    expect('pitch' in v).toBe(false);
  });

  it('writes nonzero bearing and pitch', () => {
    const v = getCurrentView(camera({ lng: 0, lat: 0, zoom: 1, bearing: 30.123, pitch: 45 }));
    expect(v.bearing).toBe(30.12);
    expect(v.pitch).toBe(45);
  });

  it('folds bearing into (-180, 180]', () => {
    expect(getCurrentView(camera({ lng: 0, lat: 0, zoom: 1, bearing: 270 })).bearing).toBe(-90);
    expect(getCurrentView(camera({ lng: 0, lat: 0, zoom: 1, bearing: -450 })).bearing).toBe(-90);
    expect('bearing' in getCurrentView(camera({ lng: 0, lat: 0, zoom: 1, bearing: 360 }))).toBe(
      false
    );
  });
});

describe('exportMapDocument', () => {
  it('writes the given view over the loaded one', () => {
    const out = exportMapDocument(doc({ view: { center: [0, 0], zoom: 1, pitch: 60 } }), {
      view: { center: [1, 2], zoom: 3 }
    });
    expect(out.view).toEqual({ center: [1, 2], zoom: 3 });
  });

  it('writes visibility back: false explicit, true removes the field (spec default)', () => {
    const out = exportMapDocument(doc(), { visibility: { a: false, b: true } });
    expect(out.layers![0]!.visible).toBe(false);
    expect('visible' in out.layers![1]!).toBe(false);
  });

  it('leaves layers the visibility map does not name alone', () => {
    const out = exportMapDocument(doc(), { visibility: {} });
    expect('visible' in out.layers![0]!).toBe(false);
    expect(out.layers![1]!.visible).toBe(false);
  });

  it('strips a data-URI thumbnail but keeps a URL one', () => {
    expect(
      exportMapDocument(doc({ thumbnail: 'data:image/png;base64,AAAA' })).thumbnail
    ).toBeUndefined();
    expect(exportMapDocument(doc({ thumbnail: 'https://example.com/t.png' })).thumbnail).toBe(
      'https://example.com/t.png'
    );
  });

  it('deep-clones: the input document is not mutated', () => {
    const input = doc({ thumbnail: 'data:image/png;base64,AAAA' });
    const before = JSON.stringify(input);
    exportMapDocument(input, { view: { center: [1, 2], zoom: 3 }, visibility: { a: false } });
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('serializeMapDocument', () => {
  it('uses 2-space indent and ends with exactly one newline', () => {
    const text = serializeMapDocument(doc());
    expect(text.startsWith('{\n  "map_version"')).toBe(true);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
  });

  it('round-trips through parseMapDocument', () => {
    const d = doc();
    expect(parseMapDocument(serializeMapDocument(d))).toEqual(d);
  });
});

describe('slugifyTitle', () => {
  it('lowercases, strips accents and collapses punctuation', () => {
    expect(slugifyTitle('US counties, from FlatGeobuf')).toBe('us-counties-from-flatgeobuf');
    expect(slugifyTitle('Café — la carte!')).toBe('cafe-la-carte');
  });

  it('falls back to "map"', () => {
    expect(slugifyTitle(undefined)).toBe('map');
    expect(slugifyTitle('***')).toBe('map');
  });
});

describe('parseMapDocument', () => {
  it('rejects invalid JSON tersely', () => {
    expect(() => parseMapDocument('{nope')).toThrow(/^invalid JSON: /);
  });

  it('rejects non-objects', () => {
    expect(() => parseMapDocument('[1,2]')).toThrow('not a map document: not an object');
    expect(() => parseMapDocument('"hi"')).toThrow('not a map document: not an object');
  });

  it('rejects documents without a layers array', () => {
    expect(() => parseMapDocument('{"title":"x"}')).toThrow('not a map document: layers missing');
  });

  it('accepts a minimal document', () => {
    expect(parseMapDocument('{"layers":[]}')).toEqual({ layers: [] });
  });
});
