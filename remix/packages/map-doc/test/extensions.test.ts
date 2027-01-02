import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRenderPlan, declareExtensions, detectExtensions, extensionUri, IMPLEMENTED_EXTENSIONS, unknownExtensions } from '../src/index.ts';
import type { MapDocument } from '../src/index.ts';

const base = (): MapDocument => ({ map_version: '0.1.0', type: 'Map', title: 'T' });

test('detectExtensions: a core-only document uses none', () => {
  const doc = base();
  doc.layers = [{ id: 'a', source: { type: 'geojson', href: 'https://x.example/a.json' } }];
  assert.deepEqual(detectExtensions(doc), []);
});

test('detectExtensions: each extension is found by its own fields', () => {
  const doc = base();
  doc.interaction = { scroll_zoom: false };
  doc.projection = 'EPSG:4326';
  doc.legend = { entries: [{ label: 'x', symbol: { type: 'fill', color: '#fff' } }] };
  doc.groups = [{ id: 'g' }];
  doc.links = [{ rel: 'derived_from', href: 'https://x.example/parent.map.json' }];
  doc.layers = [
    {
      id: 'a',
      group: 'g',
      style: { layers: [{ id: 's' }] },
      popup: { attributes: ['name'] },
      source: {
        type: 'pmtiles',
        href: 'https://x.example/a.pmtiles',
        alternates: [{ type: 'wms', href: 'https://x.example/wms', layers: 'a' }],
      },
    },
  ];
  assert.deepEqual(detectExtensions(doc), ['styles', 'legends', 'popups', 'groups', 'projections', 'provenance', 'alternates', 'ogc-services', 'controls'].map(extensionUri));
});

test('detectExtensions: source crs counts as projections; highlight as popups; provenance on a layer', () => {
  const doc = base();
  doc.layers = [{ id: 'a', highlight: true, provenance: { publisher: 'x' }, source: { type: 'cog', href: 'https://x.example/a.tif', crs: 'EPSG:32633' } }];
  assert.deepEqual(detectExtensions(doc), ['popups', 'projections', 'provenance'].map(extensionUri));
});

test('detectExtensions: any maplibre-prefixed field, on the map or a layer, counts as the maplibre extension', () => {
  const doc = base();
  doc['maplibre:terrain'] = { source: { type: 'raster-dem', tiles: ['https://x.example/{z}/{x}/{y}.webp'] }, exaggeration: 1.3 };
  assert.deepEqual(detectExtensions(doc), [extensionUri('maplibre')]);
  const layered = base();
  layered.layers = [{ id: 'a', source: { type: 'xyz', href: 'https://x.example/{z}/{x}/{y}.png' }, 'maplibre:paint-overrides': { 'raster-resampling': 'nearest' } }];
  assert.deepEqual(detectExtensions(layered), [extensionUri('maplibre')]);
});

test('declareExtensions: keeps the maplibre identifier while its fields are present, drops it when they go', () => {
  const doc = base();
  doc.extensions = [extensionUri('maplibre')];
  doc['maplibre:projection'] = { type: 'globe' };
  assert.deepEqual(declareExtensions(doc).extensions, [extensionUri('maplibre')]);
  const bare = base();
  bare.extensions = [extensionUri('maplibre')];
  assert.equal(declareExtensions(bare).extensions, undefined);
});

test('declareExtensions: writes detected identifiers, preserves foreign entries, drops stale ones', () => {
  const doc = base();
  doc.extensions = ['https://example.com/vendor/schema.json', extensionUri('ogc-services')];
  doc.layers = [{ id: 'a', legend: { entries: [] }, source: { type: 'geojson', href: 'https://x.example/a.json' } }];
  const out = declareExtensions(doc);
  assert.deepEqual(out.extensions, ['https://example.com/vendor/schema.json', extensionUri('legends')]);
  // The input document is not touched.
  assert.deepEqual(doc.extensions, ['https://example.com/vendor/schema.json', extensionUri('ogc-services')]);
});

test('declareExtensions: removes an empty extensions array and keeps an up-to-date document as is', () => {
  const doc = base();
  doc.extensions = [extensionUri('styles')];
  assert.equal(declareExtensions(doc).extensions, undefined);
  const styled = base();
  styled.layers = [{ id: 'a', style: { layers: [] }, source: { type: 'geojson', href: 'https://x.example/a.json' } }];
  styled.extensions = [extensionUri('styles')];
  assert.equal(declareExtensions(styled), styled);
});

test('unknownExtensions: every official identifier this client draws is recognized', () => {
  const doc = base();
  doc.extensions = [...IMPLEMENTED_EXTENSIONS];
  assert.deepEqual(unknownExtensions(doc), []);
});

test('an unrecognized declared extension surfaces as a map-level approximated note naming it', () => {
  const doc = base();
  const uri = 'https://cholmes.github.io/cng-map-spec/extensions/annotations/schema.json';
  doc.extensions = [uri, extensionUri('legends')];
  const plan = buildRenderPlan(doc);
  const note = plan.warnings.find((w) => w.includes(uri));
  assert.ok(note, 'expected a warning naming the identifier');
  assert.match(note as string, /^Approximated:/);
  assert.equal(plan.warnings.filter((w) => w.includes(extensionUri('legends'))).length, 0);
});
