import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  absolutizeMap,
  chooseDelivery,
  deliveries,
  deliveryAfter,
  deliveryOrder,
  isDegradingPurpose,
  layerAsDelivered,
  unresolvedReferences,
  validateMapDocument,
  withAlternate,
  withDelivery,
  wmtsTileTemplate,
} from '../src/index.ts';
import type { Layer, MapDocument, Source } from '../src/index.ts';

const SPEC_REPO = '/Users/cholmes/repos/cng-map-spec';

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
  const chosen = chooseDelivery(source, (candidate) => candidate.type === 'tilejson');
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

// --- purpose ----------------------------------------------------------------

test('a fallback never beats a delivery this client reads natively', () => {
  // "`fallback`: for environments that cannot read the ones before it" — so an
  // environment that can read them has no business taking it, however good its
  // source type scores.
  const source = withAlternate(archive, { ...tiles, purpose: 'fallback' });
  const chosen = chooseDelivery(source);
  assert.equal(chosen?.canonical, true);
  assert.equal(chosen?.purpose, 'primary');
});

test('a faster alternate is still preferred, and says so', () => {
  const source = withAlternate(archive, { ...tiles, purpose: 'faster' });
  const chosen = chooseDelivery(source);
  assert.equal(chosen?.source.type, 'tilejson');
  assert.equal(chosen?.purpose, 'faster');
  assert.equal(chosen?.degrading, undefined);
});

test('lower-fidelity and rendered are not preferred over a readable primary either', () => {
  for (const purpose of ['lower-fidelity', 'rendered'] as const) {
    const source = withAlternate(archive, { ...tiles, purpose });
    assert.equal(chooseDelivery(source)?.canonical, true, purpose);
  }
});

test('a degrading delivery is taken when it is all there is, and is marked', () => {
  const source = withAlternate(archive, { ...tiles, purpose: 'fallback' });
  const chosen = chooseDelivery(source, (candidate) => candidate.type === 'tilejson');
  assert.equal(chosen?.source.type, 'tilejson');
  assert.equal(chosen?.purpose, 'fallback');
  assert.equal(chosen?.degrading, true);
  assert.match(chosen?.reason ?? '', /purpose "fallback"/);
});

test('us-county-income takes the faster PMTiles, not the fallback tile service', () => {
  // The real sample: a `geoparquet` canonical source this client reads, a
  // `faster` PMTiles archive, and a `fallback` TileJSON. Scoring by type alone
  // picked the fallback, which is exactly the guess about intent the spec's
  // purpose rule removes.
  const doc = JSON.parse(readFileSync(`${SPEC_REPO}/samples/us-county-income.map.json`, 'utf8')) as MapDocument;
  const source = (doc.layers ?? [])[0]?.source as Source;
  const chosen = chooseDelivery(source);
  assert.equal(chosen?.source.type, 'pmtiles');
  assert.equal(chosen?.purpose, 'faster');
});

// --- wmts templates ---------------------------------------------------------

test('a wmts source with no template has no tile URL to build', () => {
  // "A client with a `template` SHOULD use it and skip the capabilities
  // document; a client without one MUST fetch capabilities or report the layer
  // skipped." Nothing is guessed from layer/style/matrix set.
  const doc = JSON.parse(readFileSync(`${SPEC_REPO}/samples/wms-wmts.map.json`, 'utf8')) as MapDocument;
  const wmts = (doc.layers ?? []).find((l) => l.source.type === 'wmts');
  assert.ok(wmts, 'the sample should still carry a templateless wmts layer');
  assert.equal(wmtsTileTemplate(wmts.source), null);
});

test('gibs-daily-earth\'s templated wmts layers build the tile URLs their templates spell', () => {
  const doc = JSON.parse(readFileSync(`${SPEC_REPO}/samples/gibs-daily-earth.map.json`, 'utf8')) as MapDocument;
  const templated = [...(doc.layers ?? []), ...(doc.basemap ? [doc.basemap] : [])].filter((l) => l.source.type === 'wmts');
  assert.equal(templated.length, 3);
  for (const layer of templated) {
    const source = layer.source as Source & { template: string; dimensions?: Record<string, string> };
    const built = wmtsTileTemplate(source);
    assert.ok(built, layer.id);
    // The expected URL, straight from the document: the matrix placeholders as
    // MapLibre spells them, dimensions filled from `dimensions`.
    const expected = source.template
      .replace('{TileMatrix}', '{z}')
      .replace('{TileRow}', '{y}')
      .replace('{TileCol}', '{x}')
      .replace('{Time}', source.dimensions?.['Time'] ?? '');
    assert.equal(built, expected, layer.id);
    assert.ok(!/\{(?!z\}|x\}|y\})/.test(built), `every placeholder but z/x/y is filled: ${built}`);
    // And one concrete tile, as MapLibre would request it.
    assert.equal(
      built.replace('{z}', '4').replace('{y}', '6').replace('{x}', '5'),
      expected.replace('{z}', '4').replace('{y}', '6').replace('{x}', '5'),
    );
  }
});

test('a template\'s other placeholders come from the source\'s own fields', () => {
  const built = wmtsTileTemplate({
    type: 'wmts',
    href: 'https://x/WMTSCapabilities.xml',
    layer: 'ortho',
    style: 'grey',
    format: 'image/jpeg',
    tile_matrix_set: 'GoogleMapsCompatible',
    dimensions: { Time: '2026-12-30' },
    template: 'https://x/{layer}/{style}/{Time}/{TileMatrixSet}/{TileMatrix}/{TileRow}/{TileCol}.{format}',
  } as Source);
  assert.equal(built, 'https://x/ortho/grey/2026-12-30/GoogleMapsCompatible/{z}/{y}/{x}.jpg');
});

// Failover: "a client MAY fall back to a later delivery when the chosen one
// fails to load."

const rendered: Source = { type: 'xyz', href: 'https://tiles.example.com/rendered/{z}/{x}/{y}.png', format: 'png', purpose: 'rendered' };
const parquet: Source = { type: 'geoparquet', href: 'https://data.example.com/places.parquet', purpose: 'fallback' };

test('deliveryOrder puts every drawable delivery in the order to try them, degrading ones last', () => {
  const source = withAlternate(withAlternate(archive, tiles), rendered);
  const order = deliveryOrder(source);
  assert.deepEqual(
    order.map((d) => d.source.type),
    ['tilejson', 'pmtiles', 'xyz'],
  );
  assert.equal(order[0]?.canonical, false);
  assert.equal(order[2]?.degrading, true);
  // The head of the order is what chooseDelivery answers.
  assert.equal(chooseDelivery(source)?.source.type, 'tilejson');
});

test('deliveryOrder leaves out what the client cannot draw', () => {
  const source = withAlternate(withAlternate(archive, tiles), rendered);
  const order = deliveryOrder(source, (candidate) => candidate.type !== 'tilejson');
  assert.deepEqual(
    order.map((d) => d.source.type),
    ['pmtiles', 'xyz'],
  );
});

test('equal type preferences keep the author\'s order', () => {
  const second: Source = { type: 'tilejson', href: 'https://mirror.example.com/places/tilejson.json' };
  const source = withAlternate(withAlternate(tiles, second), { ...tiles, href: 'https://third.example.com/tilejson.json' });
  assert.deepEqual(
    deliveryOrder(source).map((d) => d.source.href),
    [tiles.href, second.href, 'https://third.example.com/tilejson.json'],
  );
});

test('deliveryAfter hands a failed delivery on to the next one, saying the earlier one failed', () => {
  const source = withAlternate(withAlternate(archive, tiles), rendered);
  const first = chooseDelivery(source) as NonNullable<ReturnType<typeof chooseDelivery>>;
  const second = deliveryAfter(source, first);
  assert.equal(second?.source.type, 'pmtiles');
  assert.match(second?.reason ?? '', /because the tilejson delivery before it failed to load/);
  const third = deliveryAfter(source, second as NonNullable<typeof second>);
  assert.equal(third?.source.type, 'xyz');
  assert.equal(third?.purpose, 'rendered');
  assert.equal(third?.degrading, true);
});

test('the last delivery has nothing to fail over to', () => {
  const source = withAlternate(archive, tiles);
  const last = deliveryAfter(source, chooseDelivery(source) as NonNullable<ReturnType<typeof chooseDelivery>>);
  assert.equal(deliveryAfter(source, last as NonNullable<typeof last>), undefined);
  assert.equal(deliveryAfter(archive, chooseDelivery(archive) as NonNullable<ReturnType<typeof chooseDelivery>>), undefined);
});

test('failover reaches a degrading delivery only after the readable ones are spent', () => {
  const source = withAlternate(archive, parquet);
  const first = chooseDelivery(source) as NonNullable<ReturnType<typeof chooseDelivery>>;
  assert.equal(first.canonical, true);
  const next = deliveryAfter(source, first);
  assert.equal(next?.source.type, 'geoparquet');
  assert.equal(next?.purpose, 'fallback');
  // The purpose is what the client reports: approximated, naming it.
  assert.equal(isDegradingPurpose(next?.purpose), true);
});

test('withDelivery swaps the source in and leaves the canonical layer alone', () => {
  const layer = layerWith(withAlternate(archive, tiles));
  const canonical = deliveryOrder(layer.source).find((d) => d.canonical) as NonNullable<ReturnType<typeof chooseDelivery>>;
  assert.equal(withDelivery(layer, canonical), layer);
  const swapped = withDelivery(layer, chooseDelivery(layer.source) as NonNullable<ReturnType<typeof chooseDelivery>>);
  assert.equal(swapped.source.href, tiles.href);
  assert.equal(swapped.source.alternates, undefined);
});
