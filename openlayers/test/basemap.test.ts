import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findLabelBoundaryLayer, groupIntoRuns, type GlStyleLayerLite } from '../src/basemap.js';

test('findLabelBoundaryLayer prefers the first symbol layer with a text-field', () => {
  const layers: GlStyleLayerLite[] = [
    { id: 'bg', type: 'background' },
    { id: 'road-arrow', type: 'symbol', source: 'roads' }, // symbol, no text-field
    { id: 'poi-label', type: 'symbol', source: 'pois', layout: { 'text-field': '{name}' } },
    { id: 'place-label', type: 'symbol', source: 'places', layout: { 'text-field': '{name}' } },
  ];
  const boundary = findLabelBoundaryLayer(layers);
  assert.equal(boundary?.id, 'poi-label');
});

test('findLabelBoundaryLayer falls back to the first symbol layer when none has a text-field', () => {
  const layers: GlStyleLayerLite[] = [
    { id: 'bg', type: 'background' },
    { id: 'road-arrow', type: 'symbol', source: 'roads' },
    { id: 'road-shield', type: 'symbol', source: 'roads' },
  ];
  assert.equal(findLabelBoundaryLayer(layers)?.id, 'road-arrow');
});

test('findLabelBoundaryLayer is undefined with no symbol layers at all', () => {
  const layers: GlStyleLayerLite[] = [{ id: 'bg', type: 'background' }, { id: 'water', type: 'fill', source: 'water' }];
  assert.equal(findLabelBoundaryLayer(layers), undefined);
});

test('groupIntoRuns merges consecutive same-source style layers into one run', () => {
  const layers: GlStyleLayerLite[] = [
    { id: 'a', type: 'fill', source: 's1' },
    { id: 'b', type: 'fill', source: 's1' },
    { id: 'c', type: 'line', source: 's2' },
  ];
  const runs = groupIntoRuns(layers);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0].map((l) => l.id), ['a', 'b']);
  assert.deepEqual(runs[1].map((l) => l.id), ['c']);
});

test('groupIntoRuns starts a new run when the same source reappears non-consecutively', () => {
  const layers: GlStyleLayerLite[] = [
    { id: 'a', type: 'fill', source: 's1' },
    { id: 'b', type: 'fill', source: 's2' },
    { id: 'c', type: 'symbol', source: 's1' }, // s1 again, but not consecutive
  ];
  const runs = groupIntoRuns(layers);
  assert.equal(runs.length, 3);
  assert.equal(runs[2][0].id, 'c');
});

test('groupIntoRuns gives every sourceless layer (e.g. background) its own run', () => {
  const layers: GlStyleLayerLite[] = [
    { id: 'bg1', type: 'background' },
    { id: 'bg2', type: 'background' },
  ];
  const runs = groupIntoRuns(layers);
  assert.equal(runs.length, 2);
});

// --- Honouring below-labels by splitting the merged layer at the boundary ---

// ol-mapbox-style's apply() does an `instanceof HTMLElement` check on its
// target even when handed a LayerGroup; give Node a stand-in class so the
// check can simply be false.
function shimHtmlElement(t: { after: (fn: () => void) => void }): void {
  const g = globalThis as Record<string, unknown>;
  const added: string[] = [];
  const addIfMissing = (key: string, value: unknown) => {
    if (typeof g[key] === 'undefined') {
      g[key] = value;
      added.push(key);
    }
  };
  addIfMissing('HTMLElement', class {});
  // ol-mapbox-style resolves relative style/sprite URLs against location.
  addIfMissing('location', new URL('https://example.com/'));
  t.after(() => {
    for (const key of added) delete g[key];
  });
}

test('resolveBasemap splits the merged OL layer at a buried label boundary, sharing one source', async (t) => {
  shimHtmlElement(t);
  const { resolveBasemap } = await import('../src/basemap.js');
  const { default: VectorTileLayer } = await import('ol/layer/VectorTile.js');
  const style = {
    version: 8,
    sources: { omt: { type: 'vector', tiles: ['https://example.com/{z}/{x}/{y}.pbf'] } },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#eee' } },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': '#00f' } },
      { id: 'roads', type: 'line', source: 'omt', 'source-layer': 'roads', paint: { 'line-color': '#333' } },
      { id: 'place-labels', type: 'symbol', source: 'omt', 'source-layer': 'place', layout: { 'text-field': '{name}' } },
    ],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) =>
    new Response(JSON.stringify(style), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  try {
    const result = await resolveBasemap(
      { id: 'base', source: { type: 'maplibre-style', href: 'https://example.com/style.json' } },
      undefined,
      'EPSG:3857',
    );
    // Runs are [bg], [water, roads, place-labels] -> 2 OL layers with the
    // boundary buried; the split yields 3, with the seam before the labels.
    assert.equal(result.placementDegraded, undefined, `no degraded note: ${result.placementDegraded}`);
    assert.equal(result.layers.length, 3);
    assert.equal(result.labelSplitIndex, 2);
    const below = result.layers[1] as InstanceType<typeof VectorTileLayer>;
    const labels = result.layers[2] as InstanceType<typeof VectorTileLayer>;
    assert.ok(labels instanceof VectorTileLayer);
    assert.equal(labels.getSource(), below.getSource(), 'both halves share one tile source');
    assert.deepEqual(below.get('mapbox-layers'), ['water', 'roads']);
    assert.deepEqual(labels.get('mapbox-layers'), ['place-labels']);
    assert.equal(labels.get('cng-id'), 'base');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolveBasemap keeps the exact seam untouched when the boundary already starts an OL layer', async (t) => {
  shimHtmlElement(t);
  const { resolveBasemap } = await import('../src/basemap.js');
  const style = {
    version: 8,
    sources: {
      base: { type: 'vector', tiles: ['https://example.com/b/{z}/{x}/{y}.pbf'] },
      labels: { type: 'vector', tiles: ['https://example.com/l/{z}/{x}/{y}.pbf'] },
    },
    layers: [
      { id: 'water', type: 'fill', source: 'base', 'source-layer': 'water', paint: { 'fill-color': '#00f' } },
      { id: 'place-labels', type: 'symbol', source: 'labels', 'source-layer': 'place', layout: { 'text-field': '{name}' } },
    ],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(style), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  try {
    const result = await resolveBasemap(
      { id: 'base', source: { type: 'maplibre-style', href: 'https://example.com/style.json' } },
      undefined,
      'EPSG:3857',
    );
    assert.equal(result.placementDegraded, undefined);
    assert.equal(result.layers.length, 2);
    assert.equal(result.labelSplitIndex, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
