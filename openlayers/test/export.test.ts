import { test } from 'node:test';
import assert from 'node:assert/strict';
import View from 'ol/View.js';
import { fromLonLat } from 'ol/proj.js';
import { exportMapDocument, exportMapDocumentWithReport, serializeMapDocument, slugifyTitle, parseMapDocument, getCurrentView } from '../src/export.js';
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

test('exportMapDocument always drops the thumbnail and says so (a fork MUST NOT carry it over)', () => {
  for (const thumbnail of ['data:image/png;base64,AAAA', 'https://example.com/t.png', 'map.thumbnail.webp']) {
    const { doc: out, warnings } = exportMapDocumentWithReport(doc({ thumbnail }));
    assert.equal(out.thumbnail, undefined);
    assert.match(warnings.join(' '), /"thumbnail" is dropped/);
  }
});

test('exportMapDocument absolutizes every relative reference against the base URL', () => {
  const input = doc({
    links: [{ href: '../canonical.map.json', rel: 'self' }],
    legend: { entries: [{ label: 'x', symbol: { type: 'image', href: 'legend/x.png' } }] },
  });
  input.layers![0] = {
    id: 'a',
    source: {
      type: 'pmtiles',
      href: 'data/a.pmtiles',
      alternates: [{ type: 'xyz', href: 'tiles/{z}/{x}/{y}.pbf', format: 'mvt' }],
    },
    style: { href: 'styles/a.json' },
    provenance: { href: '../items/a.json' },
  };
  const out = exportMapDocument(input, { baseUrl: 'https://example.com/maps/sub/x.map.json' });

  assert.equal((out.layers![0].source as { href: string }).href, 'https://example.com/maps/sub/data/a.pmtiles');
  assert.equal(out.layers![0].style!.href, 'https://example.com/maps/sub/styles/a.json');
  assert.equal(out.layers![0].provenance!.href, 'https://example.com/maps/items/a.json');
  assert.equal(out.links![0].href, 'https://example.com/maps/canonical.map.json');
  assert.equal((out.legend!.entries[0].symbol as { href: string }).href, 'https://example.com/maps/sub/legend/x.png');
  // The xyz template survives: braces restored, not percent-encoded.
  const alternate = (out.layers![0].source as { alternates: { href: string }[] }).alternates[0];
  assert.equal(alternate.href, 'https://example.com/maps/sub/tiles/{z}/{x}/{y}.pbf');
});

test('exportMapDocument reports relative references it cannot absolutize with no base URL', () => {
  const input = doc();
  input.layers![0].source = { type: 'pmtiles', href: 'data/a.pmtiles' };
  const { doc: out, warnings } = exportMapDocumentWithReport(input);
  assert.equal((out.layers![0].source as { href: string }).href, 'data/a.pmtiles');
  assert.match(warnings.join(' '), /relative references are left as written/);
});

test('exportMapDocument leaves absolute references and data URIs alone', () => {
  const input = doc();
  input.layers![0].source = { type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.webp' };
  input.layers![0].legend = { entries: [{ label: 'x', symbol: { type: 'image', href: 'data:image/png;base64,AAAA' } }] };
  const out = exportMapDocument(input, { baseUrl: 'https://example.com/x.map.json' });
  assert.equal((out.layers![0].source as { href: string }).href, 'https://tiles.example.com/{z}/{x}/{y}.webp');
  assert.equal((out.layers![0].legend!.entries[0].symbol as { href: string }).href, 'data:image/png;base64,AAAA');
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
  assert.ok(Math.abs(v.center![0] - -122.5) < 1e-6);
  assert.ok(Math.abs(v.center![1] - 45.5) < 1e-6);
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

test('parseMapDocument accepts a layer-less document (a blank canvas is valid)', () => {
  const d = parseMapDocument('{"map_version": "0.1.0", "type": "Map", "title": "blank"}');
  assert.equal(d.layers, undefined);
  assert.equal(d.title, 'blank');
});

test('parseMapDocument rejects bad input with terse errors', () => {
  assert.throws(() => parseMapDocument('{nope'), /^Error: invalid JSON: /);
  assert.throws(() => parseMapDocument('[1,2]'), /not a map document: not an object/);
  assert.throws(() => parseMapDocument('"hi"'), /not a map document: not an object/);
  assert.throws(() => parseMapDocument('{"title": "x", "layers": 3}'), /not a map document: layers is not an array/);
});
