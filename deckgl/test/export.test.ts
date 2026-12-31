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

  it('drops the thumbnail whatever form it took', () => {
    // "A client that forks a map SHOULD drop `thumbnail` or regenerate it, and
    // MUST NOT carry it over as the fork's own." A URL thumbnail is the worse
    // half: it keeps resolving, so a stale picture never looks broken.
    expect(
      exportMapDocument(doc({ thumbnail: 'data:image/png;base64,AAAA' })).thumbnail
    ).toBeUndefined();
    expect(
      exportMapDocument(doc({ thumbnail: 'https://example.com/t.png' })).thumbnail
    ).toBeUndefined();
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

  it('accepts a layer-less document: a blank canvas is valid', () => {
    // "`layers` MAY be omitted or empty \u2014 a map with no layers and no
    // basemap is a valid blank canvas (editors start there)."
    expect(parseMapDocument('{"title":"x"}')).toEqual({ title: 'x' });
  });

  it('still rejects a layers that is not an array', () => {
    expect(() => parseMapDocument('{"layers":3}')).toThrow('not a map document: layers is not an array');
  });

  it('accepts a minimal document', () => {
    expect(parseMapDocument('{"layers":[]}')).toEqual({ layers: [] });
  });
});

describe('exportMapDocument legacy spellings', () => {
  it('rewrites extent.minzoom/maxzoom to zoom_range and never writes the old spelling', () => {
    const out = exportMapDocument(doc({ extent: { bbox: [0, 0, 1, 1], minzoom: 3, maxzoom: 12 } }));
    expect(out.extent!.zoom_range).toEqual([3, 12]);
    expect('minzoom' in out.extent!).toBe(false);
    expect('maxzoom' in out.extent!).toBe(false);
  });

  it('completes a one-ended legacy bound with the defaults 0 and 22', () => {
    expect(exportMapDocument(doc({ extent: { minzoom: 3 } })).extent!.zoom_range).toEqual([3, 22]);
    expect(exportMapDocument(doc({ extent: { maxzoom: 9 } })).extent!.zoom_range).toEqual([0, 9]);
  });

  it('keeps an authored zoom_range and drops a stale legacy pair beside it', () => {
    const out = exportMapDocument(
      doc({ extent: { zoom_range: [2, 10], minzoom: 5, maxzoom: 20 } })
    );
    expect(out.extent!.zoom_range).toEqual([2, 10]);
    expect('minzoom' in out.extent!).toBe(false);
  });

  it('turns popup.trigger:"hover" into a tooltip and never writes trigger', () => {
    const d = doc();
    d.layers![0]!.popup = { attributes: ['name'], trigger: 'hover' };
    d.layers![1]!.popup = { attributes: ['kind'], trigger: 'click' };
    const out = exportMapDocument(d);
    expect(out.layers![0]!.popup).toBeUndefined();
    expect(out.layers![0]!.tooltip).toEqual({ attributes: ['name'] });
    expect(out.layers![1]!.popup).toEqual({ attributes: ['kind'] });
    expect(serializeMapDocument(out)).not.toContain('"trigger"');
  });

  it('an explicit tooltip wins: the hover-trigger popup is dropped, not merged', () => {
    const d = doc();
    d.layers![0]!.popup = { attributes: ['a'], trigger: 'hover' };
    d.layers![0]!.tooltip = { attributes: ['b'] };
    const out = exportMapDocument(d);
    expect(out.layers![0]!.popup).toBeUndefined();
    expect(out.layers![0]!.tooltip).toEqual({ attributes: ['b'] });
  });

  it('modernizes the basemap popup too', () => {
    const d = doc({
      basemap: {
        id: 'base',
        source: { type: 'xyz', href: 'https://example.com/{z}/{x}/{y}.png' },
        popup: { attributes: ['name'], trigger: 'hover' }
      }
    });
    const out = exportMapDocument(d);
    expect(out.basemap!.popup).toBeUndefined();
    expect(out.basemap!.tooltip).toEqual({ attributes: ['name'] });
  });
});
