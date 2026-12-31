import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeAttribution, applyExclusiveToggle, buildRenderPlan, defaultView, slotOrder } from '../src/render-plan.ts';
import type { Layer, MapDocument } from '../src/types.ts';

const geo = (id: string, extra: Partial<Layer> = {}): Layer => ({
  id,
  source: { type: 'geojson', href: `https://x/${id}.geojson` },
  ...extra,
});

const doc = (layers: Layer[], rest: Partial<MapDocument> = {}): MapDocument => ({
  map_version: '0.1.0',
  type: 'Map',
  title: 'x',
  layers,
  ...rest,
});

test('entries keep document order, bottom to top', () => {
  const plan = buildRenderPlan(doc([geo('a'), geo('b'), geo('c')]));
  assert.deepEqual(plan.entries.map((e) => e.layer.id), ['a', 'b', 'c']);
  assert.deepEqual(slotOrder(plan, 'below-labels'), ['a', 'b', 'c']);
  assert.deepEqual(slotOrder(plan, 'above-labels'), []);
});

test('slot splits the stack while keeping relative order inside each', () => {
  const plan = buildRenderPlan(
    doc([geo('a'), geo('b', { slot: 'above-labels' }), geo('c'), geo('d', { slot: 'above-labels' })]),
  );
  assert.deepEqual(slotOrder(plan, 'below-labels'), ['a', 'c']);
  assert.deepEqual(slotOrder(plan, 'above-labels'), ['b', 'd']);
});

test('an absent slot defaults to below-labels without rewriting the document', () => {
  const document = doc([geo('a')]);
  const plan = buildRenderPlan(document);
  assert.equal(plan.entries[0]?.slot, 'below-labels');
  assert.equal(document.layers?.[0]?.slot, undefined);
});

test('an exclusive group keeps only the last visible member in layers order', () => {
  const plan = buildRenderPlan(
    doc([geo('a', { group: 'g' }), geo('b', { group: 'g' }), geo('c', { group: 'g' })], {
      groups: [{ id: 'g', title: 'G', visibility_mode: 'exclusive' }],
    }),
  );
  assert.deepEqual(plan.entries.map((e) => e.visible), [false, false, true]);
  assert.deepEqual(plan.entries.map((e) => e.hiddenByGroup ?? false), [true, true, false]);
  assert.match(plan.warnings.join(' '), /exclusive/);
});

test('an exclusive group may have no visible layer', () => {
  const plan = buildRenderPlan(
    doc([geo('a', { group: 'g', visible: false }), geo('b', { group: 'g', visible: false })], {
      groups: [{ id: 'g', visibility_mode: 'exclusive' }],
    }),
  );
  assert.deepEqual(plan.entries.map((e) => e.visible), [false, false]);
  assert.deepEqual(plan.warnings, []);
});

test('an exclusive group with exactly one visible member is left alone', () => {
  const plan = buildRenderPlan(
    doc([geo('a', { group: 'g', visible: false }), geo('b', { group: 'g' })], { groups: [{ id: 'g', visibility_mode: 'exclusive' }] }),
  );
  assert.deepEqual(plan.entries.map((e) => e.visible), [false, true]);
  assert.deepEqual(plan.warnings, []);
});

test('an independent group toggles freely', () => {
  const plan = buildRenderPlan(doc([geo('a', { group: 'g' }), geo('b', { group: 'g' })], { groups: [{ id: 'g' }] }));
  assert.deepEqual(plan.entries.map((e) => e.visible), [true, true]);
});

test('group members need not be contiguous; render order stays the layers array', () => {
  const plan = buildRenderPlan(
    doc([geo('a', { group: 'g' }), geo('mid'), geo('b', { group: 'g' })], { groups: [{ id: 'g', visibility_mode: 'exclusive' }] }),
  );
  assert.deepEqual(slotOrder(plan, 'below-labels'), ['a', 'mid', 'b']);
  assert.deepEqual(plan.entries.map((e) => e.visible), [false, true, true]);
});

test('the switcher is groups in groups order, then ungrouped layers top-most first', () => {
  const plan = buildRenderPlan(
    doc([geo('u1'), geo('g1a', { group: 'g1' }), geo('u2'), geo('g2a', { group: 'g2' }), geo('g1b', { group: 'g1' })], {
      groups: [{ id: 'g1', title: 'One' }, { id: 'g2', title: 'Two' }],
    }),
  );
  assert.deepEqual(
    plan.switcher.map((n) => (n.kind === 'group' ? `group:${n.group?.group.id}` : `layer:${n.entry?.layer.id}`)),
    ['group:g1', 'group:g2', 'layer:u2', 'layer:u1'],
  );
  // Members top-most first inside a group.
  assert.deepEqual(plan.switcher[0]?.group?.entries.map((e) => e.layer.id), ['g1b', 'g1a']);
});

test('toggling a member of an exclusive group turns the others off', () => {
  const plan = buildRenderPlan(
    doc([geo('a', { group: 'g' }), geo('b', { group: 'g', visible: false })], { groups: [{ id: 'g', visibility_mode: 'exclusive' }] }),
  );
  assert.deepEqual(applyExclusiveToggle(plan, 'b', true), [{ id: 'b', visible: true }, { id: 'a', visible: false }]);
  // Turning one off touches nothing else: the group may be empty.
  assert.deepEqual(applyExclusiveToggle(plan, 'a', false), [{ id: 'a', visible: false }]);
});

test('toggling in an independent group touches nothing else', () => {
  const plan = buildRenderPlan(doc([geo('a', { group: 'g' }), geo('b', { group: 'g' })], { groups: [{ id: 'g' }] }));
  assert.deepEqual(applyExclusiveToggle(plan, 'b', true), [{ id: 'b', visible: true }]);
});

test('extent.maxzoom is the highest reachable zoom, inclusive', () => {
  const plan = buildRenderPlan(doc([], { extent: { bbox: [0, 0, 1, 1], minzoom: 4, maxzoom: 16 } }));
  assert.equal(plan.minZoom, 4);
  assert.equal(plan.maxZoom, 16);
  assert.deepEqual(plan.maxBounds, [0, 0, 1, 1]);
});

test('the default view fits extent.bbox, else layer bboxes, else the world', () => {
  assert.deepEqual(defaultView(doc([])).view, { center: [0, 20], zoom: 1 });
  const fromLayers = defaultView(doc([geo('a', { bbox: [-10, -5, 10, 5] })])).view;
  assert.deepEqual(fromLayers.center, [0, 0]);
  const fromExtent = defaultView(doc([geo('a', { bbox: [-10, -5, 10, 5] })], { extent: { bbox: [100, 10, 102, 12] } })).view;
  assert.deepEqual(fromExtent.center, [101, 11]);
});

test('an authored view is reported as not default', () => {
  const plan = buildRenderPlan(doc([], { view: { center: [1, 2], zoom: 9 } }));
  assert.equal(plan.viewIsDefault, false);
  assert.deepEqual(plan.view, { center: [1, 2], zoom: 9 });
  assert.equal(buildRenderPlan(doc([])).viewIsDefault, true);
});

test('view.bbox wins over center/zoom and lands in fitBbox', () => {
  const plan = buildRenderPlan(
    doc([], { view: { center: [1, 2], zoom: 9, bbox: [-125, 24, -66, 50] } }),
  );
  assert.deepEqual(plan.fitBbox, [-125, 24, -66, 50]);
  assert.equal(plan.viewIsDefault, false);
  // The resolved center/zoom come from the box, not the authored center.
  assert.deepEqual(plan.view.center, [-95.5, 37]);
});

test('a bbox-only view resolves without center/zoom', () => {
  const plan = buildRenderPlan(doc([], { view: { bbox: [-10, -5, 10, 5] } }));
  assert.deepEqual(plan.fitBbox, [-10, -5, 10, 5]);
  assert.equal(plan.viewIsDefault, false);
  assert.equal(typeof plan.view.zoom, 'number');
});

test('an authored view with neither bbox nor center/zoom falls back to default', () => {
  const plan = buildRenderPlan(doc([geo('a', { bbox: [-10, -5, 10, 5] })], { view: { bearing: 45 } }));
  assert.equal(plan.viewIsDefault, true);
  assert.equal(plan.fitBbox, undefined);
  assert.deepEqual(plan.view.center, [0, 0]);
});

test('a style on an imagery source is a plan warning, not a crash', () => {
  const plan = buildRenderPlan(
    doc([{ id: 'img', source: { type: 'cog', href: 'https://x/a.tif' }, style: { layers: [{ id: 'z' }] } }]),
  );
  assert.equal(plan.entries[0]?.styleable, false);
  assert.match(plan.warnings.join(' '), /style is ignored/);
});

test('attribution lists map, basemap and visible layers, de-duplicated', () => {
  const document = doc([geo('a', { attribution: 'A' }), geo('b', { attribution: 'B' }), geo('c', { attribution: 'A' })], {
    attribution: 'Map',
    basemap: { id: 'bm', source: { type: 'maplibre-style', href: 'https://x/s.json' }, attribution: 'Base' },
  });
  assert.deepEqual(activeAttribution(document, new Set(['a', 'c'])), ['Map', 'Base', 'A']);
});

test('opacity is clamped into 0..1 in the plan', () => {
  const plan = buildRenderPlan(doc([geo('a', { opacity: 0.25 })]));
  assert.equal(plan.entries[0]?.opacity, 0.25);
  assert.equal(buildRenderPlan(doc([geo('b')])).entries[0]?.opacity, 1);
});

test('view.bbox carries bearing and pitch, which apply to either form', () => {
  const plan = buildRenderPlan(doc([geo('a')], { view: { bbox: [-125, 24, -66, 50], bearing: 30, pitch: 45 } }));
  assert.deepEqual(plan.fitBbox, [-125, 24, -66, 50]);
  assert.equal(plan.view.bearing, 30);
  assert.equal(plan.view.pitch, 45);
  assert.equal(plan.viewIsDefault, false);
});

test('a projection this client cannot draw is reported at map level, naming it', () => {
  // "Such a client MUST report `approximated` at map level naming the
  // projection, rather than claim the document was honoured."
  const dutch = buildRenderPlan(doc([geo('a')], { projection: 'EPSG:28992' }));
  assert.match(dutch.warnings.join(' '), /EPSG:28992/);
  assert.match(dutch.warnings.join(' '), /Approximated/);
  // Web Mercator — in either spelling — is what this client draws.
  assert.deepEqual(buildRenderPlan(doc([geo('a')], { projection: 'EPSG:3857' })).warnings, []);
  assert.deepEqual(buildRenderPlan(doc([geo('a')], { projection: { code: 'EPSG:3857' } })).warnings, []);
  assert.deepEqual(buildRenderPlan(doc([geo('a')])).warnings, []);
});

test('a group cycle is flattened and reported, not refused', () => {
  const plan = buildRenderPlan(
    doc([geo('a', { group: 'one' })], {
      groups: [
        { id: 'one', parent: 'two' },
        { id: 'two', parent: 'one' },
      ],
    }),
  );
  // The map still renders, and the switcher still shows the group.
  assert.equal(plan.entries.length, 1);
  assert.equal(plan.switcher[0]?.kind, 'group');
  assert.match(plan.warnings.join(' '), /"one", "two"/);
  assert.match(plan.warnings.join(' '), /reachable/);
});
