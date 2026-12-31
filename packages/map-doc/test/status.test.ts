import assert from 'node:assert/strict';
import test from 'node:test';
import { basemapCover, buildRenderPlan, failureReason, groupHolder, layerState } from '../src/index.ts';
import type { Layer, MapDocument } from '../src/index.ts';

const osm: Layer = {
  id: 'osm',
  title: 'OpenStreetMap tiles',
  source: { type: 'xyz', href: 'https://tile.example.com/{z}/{x}/{y}.png', format: 'png' },
};
const agea: Layer = {
  id: 'agea',
  title: 'AGEA orthophotos',
  visible: true,
  source: { type: 'tilejson', href: 'https://tiles.example.com/agea/tilejson.json', data_type: 'raster' },
  bbox: [6, 36, 19, 47],
};

const doc = (): MapDocument => ({
  map_version: '0.1.0',
  type: 'Map',
  title: 'Two ways',
  groups: [{ id: 'imagery', title: 'Imagery', visibility_mode: 'exclusive' }],
  layers: [{ ...structuredClone(agea), group: 'imagery' }, { ...structuredClone(osm), visible: true, group: 'imagery' }],
});

test('a layer an exclusive group knocked out says which layer holds the group', () => {
  const plan = buildRenderPlan(doc());
  const entry = plan.entries.find((e) => e.layer.id === 'agea');
  assert.ok(entry?.hiddenByGroup);
  const state = layerState(plan, entry, { status: 'ready' });
  assert.equal(state.kind, 'hidden-by-group');
  assert.match(state.text, /OpenStreetMap tiles/);
  assert.match(state.text, /Imagery/);
  assert.equal(state.holderId, 'osm');
});

test('groupHolder names the visible member', () => {
  const plan = buildRenderPlan(doc());
  assert.equal(groupHolder(plan, 'agea')?.layer.id, 'osm');
});

test('a hidden layer in an independent group is plain hidden, not hidden-by-group', () => {
  const independent = doc();
  independent.groups = [{ id: 'imagery', title: 'Imagery' }];
  independent.layers = [
    { ...structuredClone(agea), group: 'imagery', visible: false },
    { ...structuredClone(osm), visible: true, group: 'imagery' },
  ];
  const plan = buildRenderPlan(independent);
  assert.equal(groupHolder(plan, 'agea'), undefined);
  const entry = plan.entries.find((e) => e.layer.id === 'agea');
  assert.equal(layerState(plan, entry, undefined).kind, 'hidden');
});

test('a drawn layer just says so, and a loading one says loading', () => {
  const plan = buildRenderPlan(doc());
  const entry = plan.entries.find((e) => e.layer.id === 'osm');
  assert.equal(layerState(plan, entry, { status: 'ready' }).kind, 'loaded');
  assert.equal(layerState(plan, entry, { status: 'loading' }).kind, 'loading');
});

test('a failure reports the reason, not the raw throw', () => {
  const plan = buildRenderPlan(doc());
  const entry = plan.entries.find((e) => e.layer.id === 'osm');
  const state = layerState(plan, entry, { status: 'error', message: 'HTTP 403 on https://tile.example.com/0/0/0.png' });
  assert.equal(state.kind, 'failed');
  assert.match(state.text, /HTTP 403/);
  assert.match(state.text, /access denied/);
});

test('a note on a drawn layer is an approximation, not a failure', () => {
  const plan = buildRenderPlan(doc());
  const entry = plan.entries.find((e) => e.layer.id === 'osm');
  assert.equal(layerState(plan, entry, { status: 'ready', message: 'only the first 50,000 features were read' }).kind, 'approximated');
});

test('an alternate delivery is reported on the loaded state', () => {
  const plan = buildRenderPlan(doc());
  const entry = plan.entries.find((e) => e.layer.id === 'osm');
  const state = layerState(plan, entry, { status: 'ready', deliveredAs: 'tilejson' });
  assert.equal(state.kind, 'loaded');
  assert.match(state.text, /tilejson/);
});

test('failureReason names a CORS block for an opaque transport error', () => {
  assert.match(failureReason('Failed to fetch', 'https://data.example.com/a.pmtiles'), /CORS/);
  assert.match(failureReason('Failed to fetch', 'https://data.example.com/a.pmtiles'), /data\.example\.com/);
});

test('failureReason passes a plain message through, punctuated', () => {
  assert.equal(failureReason('no geometry column found'), 'no geometry column found.');
  assert.equal(failureReason(undefined), 'The source could not be read.');
});

test('basemapCover finds a global opaque raster over the basemap', () => {
  const plan = buildRenderPlan(doc());
  assert.equal(basemapCover(plan)?.id, 'osm');
});

test('a raster with a bbox does not count as covering everything', () => {
  const only: MapDocument = { map_version: '0.1.0', type: 'Map', title: 'Italy', layers: [{ ...structuredClone(agea), visible: true }] };
  assert.equal(basemapCover(buildRenderPlan(only)), undefined);
});

test('a transparent overlay does not count as covering', () => {
  const faint: MapDocument = { map_version: '0.1.0', type: 'Map', title: 'Faint', layers: [{ ...structuredClone(osm), visible: true, opacity: 0.4 }] };
  assert.equal(basemapCover(buildRenderPlan(faint)), undefined);
});

test('vector tiles never count as covering', () => {
  const vector: MapDocument = {
    map_version: '0.1.0',
    type: 'Map',
    title: 'Vector',
    layers: [{ id: 'v', source: { type: 'xyz', href: 'https://t.example.com/{z}/{x}/{y}.pbf', format: 'mvt' }, visible: true }],
  };
  assert.equal(basemapCover(buildRenderPlan(vector)), undefined);
});

test('a group member turned off in the document still explains the swap', () => {
  const explicit: MapDocument = {
    map_version: '0.1.0',
    type: 'Map',
    title: 'Two ways',
    groups: [{ id: 'imagery', title: 'Imagery', visibility_mode: 'exclusive' }],
    layers: [
      { ...structuredClone(agea), group: 'imagery', visible: false },
      { ...structuredClone(osm), group: 'imagery', visible: true },
    ],
  };
  const plan = buildRenderPlan(explicit);
  const entry = plan.entries.find((e) => e.layer.id === 'agea');
  assert.equal(entry?.hiddenByGroup, undefined);
  const state = layerState(plan, entry, { status: 'ready' });
  assert.equal(state.kind, 'hidden-by-group');
  assert.match(state.text, /OpenStreetMap tiles/);
});

test('a layer this client never attempted is skipped, not failed', () => {
  // "`skipped` and `failed` are separate because one is a fact about the
  // client and the other a fact about the server."
  const plan = buildRenderPlan({
    map_version: '0.1.0',
    type: 'Map',
    title: 'Unsupported',
    layers: [{ id: 'zarr', source: { type: 'zarr', href: 'https://x/a.zarr' } as never }],
  });
  const entry = plan.entries[0];
  assert.ok(entry);
  const state = layerState(plan, entry, { status: 'skipped', message: 'Not drawn: “zarr” is not a source type this client knows.' });
  assert.equal(state.kind, 'skipped');
  assert.match(state.text, /zarr/);
});

test('a local source is skipped naming the file, not failed', () => {
  const plan = buildRenderPlan({
    map_version: '0.1.0',
    type: 'Map',
    title: 'Working document',
    layers: [{ id: 'rivers', source: { type: 'local', name: 'rivers.shp' } }],
  });
  const entry = plan.entries[0];
  assert.ok(entry);
  const state = layerState(plan, entry, { status: 'skipped', message: 'Not drawn: the document does not carry this layer’s data. The reader must supply “rivers.shp”.' });
  assert.equal(state.kind, 'skipped');
  assert.match(state.text, /rivers\.shp/);
});

test('a delivery whose purpose degrades the map is approximated, naming the purpose', () => {
  const plan = buildRenderPlan({
    map_version: '0.1.0',
    type: 'Map',
    title: 'Alternates',
    layers: [{ id: 'counties', source: { type: 'geoparquet', href: 'https://x/counties.parquet' } }],
  });
  const entry = plan.entries[0];
  assert.ok(entry);
  const degraded = layerState(plan, entry, { status: 'ready', deliveredAs: 'xyz', deliveredPurpose: 'fallback' });
  assert.equal(degraded.kind, 'approximated');
  assert.match(degraded.text, /fallback/);
  // A `faster` one is the same data, so it is simply drawn.
  const faster = layerState(plan, entry, { status: 'ready', deliveredAs: 'pmtiles', deliveredPurpose: 'faster' });
  assert.equal(faster.kind, 'loaded');
});
