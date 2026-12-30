import { test } from 'node:test';
import assert from 'node:assert/strict';
import View from 'ol/View.js';
import { fromLonLat } from 'ol/proj.js';
import { exportMapDocument, serializeMapDocument, slugifyTitle, parseMapDocument, getCurrentView } from '../src/export.js';
import type { MapDocument } from '../src/types.js';

function doc(extra: Partial<MapDocument> = {}): MapDocument {
  return {
    map_version: '0.1.0',
    type: 'Map',
    title: 'Test Map',
    layers: [{ id: 'a', source: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } }],
    ...extra,
  };
}

test('exportMapDocument writes the given view back and preserves everything else', () => {
  const input = doc({ view: { center: [1, 2], zoom: 3, pitch: 30 } });
  const out = exportMapDocument(input, { view: { center: [-122.5, 45.5], zoom: 9.25 } });
  assert.deepEqual(out.view, { center: [-122.5, 45.5], zoom: 9.25, pitch: 30 }); // pitch preserved: OL has none to read back
  assert.equal(out.title, 'Test Map');
  assert.equal(out.layers!.length, 1);
  // Input untouched (deep clone).
  assert.deepEqual(input.view, { center: [1, 2], zoom: 3, pitch: 30 });
});

test('exportMapDocument strips a data-URI thumbnail but keeps a URL one', () => {
  const stripped = exportMapDocument(doc({ thumbnail: 'data:image/png;base64,AAAA' }));
  assert.equal(stripped.thumbnail, undefined);
  const kept = exportMapDocument(doc({ thumbnail: 'https://example.com/t.png' }));
  assert.equal(kept.thumbnail, 'https://example.com/t.png');
});

test('exportMapDocument writes layer visibility back: false set, true removes the field (spec default)', () => {
  const input = doc();
  input.layers!.push({ id: 'b', visible: true, source: { type: 'xyz', href: 'https://e.com/{z}/{x}/{y}.png' } });
  const out = exportMapDocument(input, { visibility: { a: false, b: true } });
  assert.equal(out.layers![0].visible, false);
  assert.equal('visible' in out.layers![1], false);
});

test('exportMapDocument leaves layers without tracked visibility alone', () => {
  const input = doc();
  input.layers![0].visible = false;
  const out = exportMapDocument(input, { visibility: {} });
  assert.equal(out.layers![0].visible, false);
});

test('getCurrentView converts the OL Web Mercator center to lon/lat and passes zoom through', () => {
  const view = new View({ center: fromLonLat([-122.5, 45.5]), zoom: 9 });
  const fakeMap = { getView: () => view } as unknown as import('ol/Map.js').default;
  const v = getCurrentView(fakeMap)!;
  assert.ok(Math.abs(v.center[0] - -122.5) < 1e-6);
  assert.ok(Math.abs(v.center[1] - 45.5) < 1e-6);
  assert.equal(v.zoom, 9);
  assert.equal(v.bearing, undefined); // no rotation -> no bearing field
});

test('getCurrentView converts OL rotation (radians, ccw) to spec bearing (degrees, cw)', () => {
  const view = new View({ center: [0, 0], zoom: 2, rotation: -Math.PI / 2 });
  const fakeMap = { getView: () => view } as unknown as import('ol/Map.js').default;
  assert.equal(getCurrentView(fakeMap)!.bearing, 90);
});

test('serializeMapDocument pretty-prints with 2-space indent and a trailing newline', () => {
  const s = serializeMapDocument(doc());
  assert.ok(s.endsWith('}\n'));
  assert.ok(s.includes('\n  "map_version": "0.1.0"'));
  assert.deepEqual(JSON.parse(s).title, 'Test Map');
});

test('slugifyTitle slugifies for the download filename', () => {
  assert.equal(slugifyTitle('Test Map'), 'test-map');
  assert.equal(slugifyTitle('  Café: Zürich / 2024!  '), 'cafe-zurich-2024');
  assert.equal(slugifyTitle(''), 'map');
  assert.equal(slugifyTitle(undefined), 'map');
});

test('parseMapDocument accepts a minimal document', () => {
  const d = parseMapDocument('{"layers": [], "title": "x"}');
  assert.deepEqual(d.layers, []);
});

test('parseMapDocument rejects bad input with terse errors', () => {
  assert.throws(() => parseMapDocument('{nope'), /^Error: invalid JSON: /);
  assert.throws(() => parseMapDocument('[1,2]'), /not a map document: not an object/);
  assert.throws(() => parseMapDocument('"hi"'), /not a map document: not an object/);
  assert.throws(() => parseMapDocument('{"title": "x"}'), /not a map document: layers missing/);
});
