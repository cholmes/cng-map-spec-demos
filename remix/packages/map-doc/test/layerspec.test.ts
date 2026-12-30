import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromLayerSpec, LAYER_SPEC, timelineAsExclusiveGroup, toLayerSpec, type LayerSpec } from '../src/layerspec.ts';
import { validateMapDocument } from '../src/validate.ts';
import type { Layer } from '../src/types.ts';

const spec = (partial: Partial<LayerSpec> & Pick<LayerSpec, 'kind' | 'source'>): LayerSpec => ({
  spec: LAYER_SPEC,
  id: 'l',
  title: 'L',
  attribution: [],
  ...partial,
});

const unwrap = <T,>(c: { ok: true; value: T } | { ok: false; reason: string }): T => {
  if (!c.ok) throw new Error(c.reason);
  return c.value;
};

test('pmtiles vector round-trips through LayerSpec', () => {
  const layer: Layer = {
    id: 'places',
    title: 'Places',
    source: { type: 'pmtiles', href: 'https://x/a.pmtiles', data_type: 'vector', source_layers: ['places'] },
    style: { href: 'https://x/style.json' },
    bbox: [-10, -5, 10, 5],
  };
  const asSpec = unwrap(toLayerSpec(layer));
  assert.equal(asSpec.kind, 'pmtiles-vector');
  assert.deepEqual(asSpec.source, { url: 'https://x/a.pmtiles', layers: ['places'], style: { url: 'https://x/style.json' } });
  const back = unwrap(fromLayerSpec(asSpec));
  assert.deepEqual(back.source, layer.source);
  assert.deepEqual(back.style, layer.style);
  assert.deepEqual(back.bbox, layer.bbox);
  assert.equal(back.id, layer.id);
  assert.equal(back.title, layer.title);
});

test('geojson round-trips, both by url and inline', () => {
  const byUrl: Layer = { id: 'g', source: { type: 'geojson', href: 'https://x/a.geojson' } };
  assert.deepEqual(unwrap(fromLayerSpec(unwrap(toLayerSpec(byUrl)))).source, byUrl.source);
  const inline: Layer = { id: 'g', source: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } };
  assert.deepEqual(unwrap(fromLayerSpec(unwrap(toLayerSpec(inline)))).source, inline.source);
});

test('cog round-trips its href but loses its render parameters', () => {
  const layer: Layer = { id: 'c', source: { type: 'cog', href: 'https://x/a.tif', colormap_name: 'blues', rescale: [[0, 1]] } };
  const asSpec = toLayerSpec(layer);
  assert.ok(asSpec.ok);
  assert.match(asSpec.notes.join(' '), /render parameters \(colormap_name, rescale\).*dropped/);
  const back = unwrap(fromLayerSpec(asSpec.value));
  assert.deepEqual(back.source, { type: 'cog', href: 'https://x/a.tif' });
});

test('an xyz raster round-trips through raster-tiles', () => {
  const layer: Layer = {
    id: 'r',
    source: { type: 'xyz', href: 'https://x/{z}/{x}/{y}.png', format: 'png', min_tile_zoom: 2, max_tile_zoom: 14, scheme: 'tms' },
  };
  const asSpec = unwrap(toLayerSpec(layer));
  assert.equal(asSpec.kind, 'raster-tiles');
  assert.deepEqual(asSpec.source, { tiles: ['https://x/{z}/{x}/{y}.png'], minzoom: 2, maxzoom: 14, scheme: 'tms' });
  assert.deepEqual(unwrap(fromLayerSpec(asSpec)).source, layer.source);
});

test('the kinds with no Layer Object equivalent say why', () => {
  for (const [kind, source, pattern] of [
    ['scenes', { collectionUrl: 'https://c', items: { kind: 'parquet', url: 'https://c/i.parquet' } }, /imagery search/],
    ['timeline', { chunks: [] }, /deferred/],
    ['table', { url: 'https://c/t.parquet' }, /nothing to draw/],
    ['unsupported', { reason: 'Zarr data' }, /Zarr data/],
  ] as const) {
    const result = fromLayerSpec(spec({ kind, source: source as Record<string, unknown> }));
    assert.equal(result.ok, false, `${kind} should not convert`);
    if (!result.ok) assert.match(result.reason, pattern);
  }
});

test('the source types with no LayerSpec kind say why', () => {
  const cases: [Layer['source'], RegExp][] = [
    [{ type: 'geoparquet', href: 'https://x/a.parquet' }, /no geoparquet kind/],
    [{ type: 'flatgeobuf', href: 'https://x/a.fgb' }, /no flatgeobuf kind/],
    [{ type: 'wms', href: 'https://x/wms', layers: ['a'] }, /no WMS kind/],
    [{ type: 'wmts', href: 'https://x/wmts', layer: 'a' }, /no WMTS kind/],
    [{ type: 'maplibre-style', href: 'https://x/s.json' }, /whole MapLibre style/],
    [{ type: 'pmtiles', href: 'https://x/a.pmtiles', data_type: 'raster' }, /raster PMTiles/],
    [{ type: 'tilejson', href: 'https://x/tj.json', data_type: 'vector' }, /vector tiles delivered as tilejson/],
    [{ type: 'ogc-tiles', href: 'https://x/ts.json', data_type: 'raster' }, /resolved to tile templates/],
  ];
  for (const [source, pattern] of cases) {
    const result = toLayerSpec({ id: 'x', source });
    assert.equal(result.ok, false, `${source.type} should not convert`);
    if (!result.ok) assert.match(result.reason, pattern);
  }
});

test('an unannotated pmtiles source converts as vector, with a note', () => {
  const result = toLayerSpec({ id: 'x', source: { type: 'pmtiles', href: 'https://x/a.pmtiles' } });
  assert.ok(result.ok);
  assert.match(result.notes.join(' '), /assumed vector/);
});

test('an inline style patch cannot ride along in a LayerSpec', () => {
  const result = toLayerSpec({
    id: 'x',
    source: { type: 'pmtiles', href: 'https://x/a.pmtiles', data_type: 'vector' },
    style: { href: 'https://x/s.json', layers: [{ id: 'a' }] },
  });
  assert.ok(result.ok);
  assert.match(result.notes.join(' '), /patch cannot be carried in a LayerSpec/);
});

test('provenance is attached on the way in from a catalog', () => {
  const layer = unwrap(
    fromLayerSpec(spec({ kind: 'cog', source: { url: 'https://x/a.tif' } }), {
      provenance: { href: 'https://c/collection.json', type: 'application/json', asset: 'image' },
    }),
  );
  assert.deepEqual(layer.provenance, { href: 'https://c/collection.json', type: 'application/json', asset: 'image' });
});

test('a converted layer is a valid document member', () => {
  const layer = unwrap(fromLayerSpec(spec({ kind: 'pmtiles-vector', source: { url: 'https://x/a.pmtiles', layers: ['l'] } })));
  const result = validateMapDocument({ map_version: '0.1.0', type: 'Map', title: 'x', layers: [layer] });
  assert.equal(result.valid, true, JSON.stringify(result.errors));
});

test('attribution is folded into the single string the Layer Object has', () => {
  const layer = unwrap(
    fromLayerSpec(spec({ kind: 'cog', source: { url: 'https://x/a.tif' }, attribution: [{ text: 'Someone', license: 'CC-BY-4.0' }] })),
  );
  assert.equal(layer.attribution, 'Someone · CC-BY-4.0');
});

test('a timeline becomes dated layers in an exclusive group', () => {
  const converted = timelineAsExclusiveGroup(
    spec({
      kind: 'timeline',
      source: {
        chunks: [
          { id: 'c1', url: 'https://x/1.pmtiles', start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' },
          { id: 'c2', url: 'https://x/2.pmtiles', start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' },
        ],
      },
    }),
  );
  assert.ok(converted);
  assert.equal(converted.group.visibility_mode, 'exclusive');
  assert.deepEqual(converted.layers.map((l) => l.id), ['l:c1', 'l:c2']);
  assert.deepEqual(converted.layers.map((l) => l.visible), [true, false]);
  const result = validateMapDocument({ map_version: '0.1.0', type: 'Map', title: 'x', layers: converted.layers, groups: [converted.group] });
  assert.equal(result.valid, true, JSON.stringify(result.errors));
});

test('temporal and thumbnail are dropped, and said to be', () => {
  const result = fromLayerSpec(
    spec({ kind: 'cog', source: { url: 'https://x/a.tif' }, temporal: ['2026-01-01', null], thumbnail: 'https://x/t.png' }),
  );
  assert.ok(result.ok);
  assert.match(result.notes.join(' '), /temporal has no Layer Object field/);
  assert.match(result.notes.join(' '), /thumbnail has no per-layer field/);
});
