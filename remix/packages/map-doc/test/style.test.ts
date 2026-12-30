import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bindStyleLayers,
  labelBoundary,
  labelBoundaryId,
  mergeGlyphs,
  mergeSprites,
  mergeStyle,
  namespacedId,
  resolveStyle,
} from '../src/style.ts';
import type { Layer, StyleLayer, Unknown } from '../src/types.ts';

const sheet = (layers: StyleLayer[], extra: Unknown = {}): Unknown => ({ version: 8, sources: {}, layers, ...extra });

test('resolveStyle takes only the four keys that apply', () => {
  const resolved = resolveStyle(undefined, sheet([{ id: 'a', type: 'fill' }], {
    glyphs: 'fonts/{fontstack}/{range}.pbf',
    sprite: 'sprites/basic',
    'font-faces': [{ 'font-family': 'X' }],
    center: [1, 2],
    terrain: { source: 't' },
    sources: { data: { type: 'vector' } },
  }), 'https://host/styles/theme.json');
  assert.equal(resolved.layers.length, 1);
  assert.equal(resolved.glyphs, 'https://host/styles/fonts/{fontstack}/{range}.pbf');
  assert.equal(resolved.sprite, 'https://host/styles/sprites/basic');
  assert.equal(resolved.fontFaces?.length, 1);
  assert.match(resolved.notes.join(' '), /Ignored from the referenced stylesheet.*sources.*center.*terrain/);
});

test('a Layer Style profile sheet with no sources resolves fine', () => {
  // The spec's recommended form, and what tiles.portolan-sdi.org publishes:
  // no `sources` at all, every layer's `source` the reserved name `data`.
  const profile: Unknown = { version: 8, name: 'Points', layers: [{ id: 'p', type: 'circle', source: 'data', 'source-layer': 'addresses' }] };
  const resolved = resolveStyle(undefined, profile, 'https://t/styles/a.json');
  assert.equal(resolved.layers.length, 1);
  assert.equal(resolved.notes.length, 0);
});

test('inline layers patch a referenced sheet by id, and append otherwise', () => {
  const referenced = sheet([
    { id: 'base-fill', type: 'fill', paint: { 'fill-color': '#111' } },
    { id: 'base-line', type: 'line' },
  ]);
  const resolved = resolveStyle(
    { href: 'https://x/s.json', layers: [{ id: 'base-fill', type: 'fill', paint: { 'fill-color': '#f00' } }, { id: 'extra', type: 'circle' }] },
    referenced,
    'https://x/s.json',
  );
  assert.deepEqual(resolved.layers.map((l) => l.id), ['base-fill', 'base-line', 'extra']);
  // "replaces it" — whole-object replacement, not a deep merge.
  assert.deepEqual(resolved.layers[0]?.['paint'], { 'fill-color': '#f00' });
});

test('a patch is whole-object: a property the inline layer omits is gone', () => {
  const referenced = sheet([{ id: 'a', type: 'line', paint: { 'line-color': '#000', 'line-width': 5 } }]);
  const resolved = resolveStyle({ href: 'https://x/s.json', layers: [{ id: 'a', type: 'line', paint: { 'line-color': '#0f0' } }] }, referenced);
  assert.deepEqual(resolved.layers[0]?.['paint'], { 'line-color': '#0f0' });
});

test('inline-only style needs no sheet', () => {
  const resolved = resolveStyle({ layers: [{ id: 'only', type: 'fill' }] });
  assert.deepEqual(resolved.layers.map((l) => l.id), ['only']);
});

test('binding keeps only style layers whose source-layer is in the data', () => {
  const layers: StyleLayer[] = [
    { id: 'a', type: 'circle', 'source-layer': 'places' },
    { id: 'b', type: 'fill', 'source-layer': 'absent' },
    { id: 'c', type: 'line' },
  ];
  const bound = bindStyleLayers(layers, { availableSourceLayers: ['places', 'roads'] });
  assert.deepEqual(bound.layers.map((l) => l.id), ['a']);
  assert.deepEqual(bound.dropped.map((d) => d.id), ['b', 'c']);
  assert.match(bound.dropped[0]?.reason ?? '', /not in the data/);
});

test('source_layers restricts the binding further', () => {
  const layers: StyleLayer[] = [
    { id: 'a', type: 'circle', 'source-layer': 'places' },
    { id: 'b', type: 'line', 'source-layer': 'roads' },
  ];
  const bound = bindStyleLayers(layers, { availableSourceLayers: ['places', 'roads'], restrictTo: ['places'] });
  assert.deepEqual(bound.layers.map((l) => l.id), ['a']);
  assert.match(bound.dropped[0]?.reason ?? '', /excluded by source_layers/);
});

test('a single feature set ignores source-layer and keeps every layer', () => {
  const layers: StyleLayer[] = [
    { id: 'a', type: 'fill', 'source-layer': 'whatever' },
    { id: 'b', type: 'circle' },
  ];
  const bound = bindStyleLayers(layers);
  assert.deepEqual(bound.layers.map((l) => l.id), ['a', 'b']);
  assert.equal(bound.layers[0]?.['source-layer'], undefined);
  assert.deepEqual(bound.dropped, []);
});

test('merge namespaces ids and substitutes the source', () => {
  const layer: Layer = { id: 'coffee shops', source: { type: 'geojson', href: 'https://x/a.geojson' } };
  const merged = mergeStyle(layer, [{ id: 'circles', type: 'circle', source: 'data' }], { sourceId: 'src-1' });
  assert.equal(merged.layers[0]?.id, 'coffee shops:circles');
  assert.equal(merged.layers[0]?.['source'], 'src-1');
  assert.equal(namespacedId('a', 'b'), 'a:b');
});

test('two layers sharing one stylesheet get distinct ids', () => {
  const style: StyleLayer[] = [{ id: 'circles', type: 'circle' }];
  const a = mergeStyle({ id: 'x', source: { type: 'geojson', href: 'h' } }, style, { sourceId: 's-x' });
  const b = mergeStyle({ id: 'y', source: { type: 'geojson', href: 'h' } }, style, { sourceId: 's-y' });
  assert.notEqual(a.layers[0]?.id, b.layers[0]?.id);
});

test('a Layer zoom range intersects the style layer zoom range', () => {
  const style: StyleLayer[] = [
    { id: 'a', type: 'fill', minzoom: 5, maxzoom: 12 },
    { id: 'b', type: 'fill' },
  ];
  const merged = mergeStyle({ id: 'L', minzoom: 8, maxzoom: 20, source: { type: 'geojson', href: 'h' } }, style, { sourceId: 's' });
  assert.equal(merged.layers[0]?.['minzoom'], 8);
  assert.equal(merged.layers[0]?.['maxzoom'], 12);
  assert.equal(merged.layers[1]?.['minzoom'], 8);
  assert.equal(merged.layers[1]?.['maxzoom'], 20);
});

test('opacity is applied through the injected opacityPaint', () => {
  const opacityPaint = (l: StyleLayer, factor: number): Unknown => ({
    'fill-opacity': typeof (l['paint'] as Unknown | undefined)?.['fill-opacity'] === 'number' ? ((l['paint'] as Unknown)['fill-opacity'] as number) * factor : factor,
  });
  const merged = mergeStyle({ id: 'L', opacity: 0.5, source: { type: 'geojson', href: 'h' } }, [{ id: 'a', type: 'fill', paint: { 'fill-opacity': 0.8, 'fill-color': '#f00' } }], {
    sourceId: 's',
    opacityPaint,
  });
  assert.equal((merged.layers[0]?.['paint'] as Unknown)['fill-opacity'], 0.4);
  // The rest of the paint survives.
  assert.equal((merged.layers[0]?.['paint'] as Unknown)['fill-color'], '#f00');
});

test('opacity 1 leaves the paint untouched', () => {
  const merged = mergeStyle({ id: 'L', opacity: 1, source: { type: 'geojson', href: 'h' } }, [{ id: 'a', type: 'fill', paint: { 'fill-opacity': 0.8 } }], {
    sourceId: 's',
    opacityPaint: () => ({ 'fill-opacity': 0 }),
  });
  assert.equal((merged.layers[0]?.['paint'] as Unknown)['fill-opacity'], 0.8);
});

test('sprite namespacing rewrites literal icon names and reports expressions', () => {
  const merged = mergeStyle({ id: 'L', source: { type: 'geojson', href: 'h' } }, [
    { id: 'icons', type: 'symbol', layout: { 'icon-image': 'pin' } },
    { id: 'expr', type: 'symbol', layout: { 'icon-image': ['get', 'icon'] } },
    { id: 'pat', type: 'fill', paint: { 'fill-pattern': 'hatch' } },
  ], { sourceId: 's', spriteId: 'L' });
  assert.equal((merged.layers[0]?.['layout'] as Unknown)['icon-image'], 'L:pin');
  assert.equal((merged.layers[2]?.['paint'] as Unknown)['fill-pattern'], 'L:hatch');
  assert.deepEqual(merged.unrewritableIcons, ['expr.icon-image']);
});

test('glyph precedence is basemap, else the first layer that declares one', () => {
  assert.equal(mergeGlyphs('base/{fontstack}/{range}.pbf', ['a', 'b']), 'base/{fontstack}/{range}.pbf');
  assert.equal(mergeGlyphs(undefined, [undefined, 'b', 'c']), 'b');
  assert.equal(mergeGlyphs(undefined, [undefined]), undefined);
});

test('sprites merge into the multi-sprite form, the basemap keeping the default id', () => {
  assert.equal(mergeSprites('https://b/sprite', []), 'https://b/sprite');
  assert.deepEqual(mergeSprites('https://b/sprite', [{ layerId: 'L', sprite: 'https://l/sprite' }]), [
    { id: 'default', url: 'https://b/sprite' },
    { id: 'L', url: 'https://l/sprite' },
  ]);
  assert.equal(mergeSprites(undefined, []), undefined);
});

test('the label boundary is the first symbol layer with a text-field', () => {
  const layers: StyleLayer[] = [
    { id: 'bg', type: 'background' },
    { id: 'roads', type: 'line' },
    { id: 'road-arrows', type: 'symbol', layout: { 'icon-image': 'arrow' } },
    { id: 'place-labels', type: 'symbol', layout: { 'text-field': '{name}' } },
    { id: 'more-labels', type: 'symbol', layout: { 'text-field': '{name}' } },
  ];
  assert.equal(labelBoundary(layers), 3);
  assert.equal(labelBoundaryId(layers), 'place-labels');
});

test('with no labelled symbol layer the boundary falls back to the first symbol layer', () => {
  const layers: StyleLayer[] = [
    { id: 'bg', type: 'background' },
    { id: 'arrows', type: 'symbol', layout: { 'icon-image': 'arrow' } },
  ];
  assert.equal(labelBoundary(layers), 1);
  assert.equal(labelBoundaryId(layers), 'arrows');
});

test('with no symbol layer at all the boundary is the end of the basemap', () => {
  const layers: StyleLayer[] = [{ id: 'bg', type: 'background' }, { id: 'r', type: 'line' }];
  assert.equal(labelBoundary(layers), 2);
  assert.equal(labelBoundaryId(layers), undefined);
});
