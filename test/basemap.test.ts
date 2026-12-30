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
