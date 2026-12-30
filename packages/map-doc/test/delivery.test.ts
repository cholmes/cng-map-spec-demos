import assert from 'node:assert/strict';
import test from 'node:test';
import { absolutizeMap, chooseDelivery, deliveries, layerAsDelivered, unresolvedReferences, validateMapDocument, withAlternate } from '../src/index.ts';
import type { Layer, MapDocument, Source } from '../src/index.ts';

const archive: Source = {
  type: 'pmtiles',
  href: 'https://data.example.com/places.pmtiles',
  data_type: 'vector',
  source_layers: ['places'],
};

const tiles: Source = {
  type: 'tilejson',
  href: 'https://tiles.example.com/places/tilejson.json',
  data_type: 'vector',
  source_layers: ['places'],
};

const layerWith = (source: Source): Layer => ({ id: 'places', title: 'Places', source });

const docWith = (layer: Layer): MapDocument => ({
  map_version: '0.1.0',
  type: 'Map',
  title: 'Deliveries',
  layers: [layer],
});

test('deliveries lists the canonical source first, then the alternates in order', () => {
  const source = withAlternate(archive, tiles);
  const list = deliveries(source);
  assert.equal(list.length, 2);
  assert.equal(list[0]?.canonical, true);
  assert.equal(list[0]?.source.type, 'pmtiles');
  assert.equal(list[1]?.source.type, 'tilejson');
  assert.equal(list[1]?.position, 1);
});

test('a client that supports only the alternate uses it', () => {
  const source = withAlternate(archive, tiles);
  const chosen = chooseDelivery(source, (type) => type === 'tilejson');
  assert.equal(chosen?.source.type, 'tilejson');
  assert.equal(chosen?.canonical, false);
});

test('a ready-made tile service beats range-reading the archive, even though both are supported', () => {
  const source = withAlternate(archive, tiles);
  const chosen = chooseDelivery(source);
  assert.equal(chosen?.source.type, 'tilejson');
  assert.match(chosen?.reason ?? '', /rather than reading the pmtiles source directly/);
});

test('with nothing supported there is no delivery at all', () => {
  assert.equal(chooseDelivery(archive, () => false), undefined);
});

test('the canonical source wins when nothing scores higher', () => {
  const source = withAlternate(tiles, { type: 'geoparquet', href: 'https://data.example.com/places.parquet' });
  assert.equal(chooseDelivery(source)?.canonical, true);
});

test('layerAsDelivered swaps in the chosen delivery and drops the alternates from it', () => {
  const layer = layerWith(withAlternate(archive, tiles));
  const { layer: delivered } = layerAsDelivered(layer);
  assert.equal(delivered.source.type, 'tilejson');
  assert.equal(delivered.source.href, tiles.href);
  assert.equal(delivered.source.alternates, undefined);
  assert.deepEqual(delivered.source['source_layers'], ['places']);
});

test('withAlternate never nests alternates and never duplicates an entry', () => {
  const once = withAlternate(archive, { ...tiles, alternates: [archive] });
  assert.equal(once.alternates?.length, 1);
  assert.equal(once.alternates?.[0]?.alternates, undefined);
  const twice = withAlternate(once, tiles);
  assert.equal(twice.alternates?.length, 1);
});

test('an alternate carrying its own alternates is an error', () => {
  const doc = docWith(layerWith({ ...archive, alternates: [{ ...tiles, alternates: [archive] }] }));
  const result = validateMapDocument(doc);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => /MUST NOT carry alternates/.test(e.message)));
});

test('an alternate that delivers raster where the canonical delivers vector is a warning', () => {
  const doc = docWith(layerWith(withAlternate(archive, { type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.png', format: 'png' })));
  const result = validateMapDocument(doc);
  assert.equal(result.valid, true);
  assert.ok(result.warnings.some((w) => /the Layer's style cannot apply to both/.test(w.message)));
});

test('an alternate with different source-layer names is an error', () => {
  const doc = docWith(layerWith(withAlternate(archive, { ...tiles, source_layers: ['somewhere_else'] })));
  const result = validateMapDocument(doc);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => /same source-layer names/.test(e.message)));
});

test('absolutize reaches inside alternates', () => {
  const doc: MapDocument = {
    map_version: '0.1.0',
    type: 'Map',
    title: 'Relative',
    links: [{ href: 'https://maps.example.com/a.map.json', rel: 'self' }],
    layers: [layerWith({ type: 'pmtiles', href: 'data/places.pmtiles', alternates: [{ type: 'xyz', href: 'tiles/{z}/{x}/{y}.pbf', format: 'mvt' }] })],
  };
  const out = absolutizeMap(doc);
  const source = out.layers?.[0]?.source;
  assert.equal(source?.href, 'https://maps.example.com/data/places.pmtiles');
  assert.equal(source?.alternates?.[0]?.href, 'https://maps.example.com/tiles/{z}/{x}/{y}.pbf');
  assert.deepEqual(unresolvedReferences(out), []);
});

test('a relative alternate with no base is reported unresolved', () => {
  const doc = docWith(layerWith({ type: 'pmtiles', href: 'https://data.example.com/a.pmtiles', alternates: [{ type: 'tilejson', href: './tilejson.json' }] }));
  assert.deepEqual(unresolvedReferences(absolutizeMap(doc)), ['layers[0].source.alternates[0].href: ./tilejson.json']);
});
