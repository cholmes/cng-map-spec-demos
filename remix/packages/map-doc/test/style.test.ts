import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  bindStyleLayers,
  defaultPortrayal,
  labelBoundary,
  labelBoundaryId,
  mergeGlyphs,
  mergeSprites,
  mergeStyle,
  namespacedId,
  resolveStyle,
} from '../src/style.ts';
import type { Layer, StyleLayer, Unknown } from '../src/types.ts';

const SPEC_REPO = '/Users/cholmes/repos/cng-map-spec';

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

test('inline layers merge into the referenced sheet by id, and an id it lacks is ignored', () => {
  const referenced = sheet([
    { id: 'base-fill', type: 'fill', paint: { 'fill-color': '#111' } },
    { id: 'base-line', type: 'line' },
  ]);
  const resolved = resolveStyle(
    { href: 'https://x/s.json', layers: [{ id: 'base-fill', type: 'fill', paint: { 'fill-color': '#f00' } }, { id: 'extra', type: 'circle' }] },
    referenced,
    'https://x/s.json',
  );
  // "An inline layer naming an id the style lacks is *ignored*, not appended."
  assert.deepEqual(resolved.layers.map((l) => l.id), ['base-fill', 'base-line']);
  assert.deepEqual(resolved.layers[0]?.['paint'], { 'fill-color': '#f00' });
  assert.match(resolved.notes.join(' '), /no layer "extra"/);
});

test('the patch is RFC 7396: properties the override omits survive, null deletes, arrays replace', () => {
  const referenced = sheet([
    {
      id: 'a',
      type: 'line',
      filter: ['==', ['get', 'kind'], 'road'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#000', 'line-width': 5, 'line-dasharray': [2, 2] },
    },
  ]);
  const resolved = resolveStyle(
    {
      href: 'https://x/s.json',
      layers: [{ id: 'a', filter: ['==', ['get', 'kind'], 'rail'], layout: { 'line-cap': null }, paint: { 'line-color': '#0f0', 'line-dasharray': [4] } }],
    },
    referenced,
  );
  const patched = resolved.layers[0] as Record<string, unknown>;
  // Objects merge recursively: the width the publisher wrote is still there.
  assert.deepEqual(patched['paint'], { 'line-color': '#0f0', 'line-width': 5, 'line-dasharray': [4] });
  // An explicit null deletes the member it names.
  assert.deepEqual(patched['layout'], { 'line-join': 'round' });
  // Arrays replace outright rather than merging index by index.
  assert.deepEqual(patched['filter'], ['==', ['get', 'kind'], 'rail']);
  assert.equal(patched['type'], 'line');
});

test('a style.href whose fetch failed leaves the inline layers as the whole style', () => {
  const resolved = resolveStyle({ href: 'https://x/s.json', layers: [{ id: 'a', type: 'fill' }] });
  assert.deepEqual(resolved.layers.map((l) => l.id), ['a']);
  assert.match(resolved.notes.join(' '), /could not be read/);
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
  // "A style layer naming no `source-layer` at all is kept" — `c` binds; only
  // the layer naming a source-layer the data does not have is dropped.
  assert.deepEqual(bound.layers.map((l) => l.id), ['a', 'c']);
  assert.deepEqual(bound.dropped.map((d) => d.id), ['b']);
  assert.match(bound.dropped[0]?.reason ?? '', /not in the data/);
  assert.equal(bound.restrictionUnbound, 0);
});

test('source_layers restricts the binding further', () => {
  const layers: StyleLayer[] = [
    { id: 'a', type: 'circle', 'source-layer': 'places' },
    { id: 'b', type: 'line', 'source-layer': 'roads' },
  ];
  const bound = bindStyleLayers(layers, { availableSourceLayers: ['places', 'roads'], restrictTo: ['places'] });
  assert.deepEqual(bound.layers.map((l) => l.id), ['a']);
  assert.match(bound.dropped[0]?.reason ?? '', /excluded by source_layers/);
  // "Clients SHOULD report how many of the stylesheet's layers the
  // restriction left unbound."
  assert.equal(bound.restrictionUnbound, 1);
});

test('a style layer naming no source-layer is kept, even under a source_layers restriction', () => {
  // "The restriction says which of the data's layers are in play, not that a
  // style layer must name one" — the background stays; only `roads` is the
  // restriction's doing.
  const layers: StyleLayer[] = [
    { id: 'background', type: 'background' },
    { id: 'a', type: 'circle', 'source-layer': 'places' },
    { id: 'b', type: 'line', 'source-layer': 'roads' },
    { id: 'c', type: 'fill', 'source-layer': 'absent' },
  ];
  const bound = bindStyleLayers(layers, { availableSourceLayers: ['places', 'roads'], restrictTo: ['places'] });
  assert.deepEqual(bound.layers.map((l) => l.id), ['background', 'a']);
  assert.deepEqual(bound.dropped.map((d) => d.id), ['b', 'c']);
  // `b` was excluded by source_layers; `c` was never in the data — only the
  // restriction's own exclusions are counted.
  assert.equal(bound.restrictionUnbound, 1);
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

// --- the normative default portrayal ----------------------------------------

test('the default portrayal is the spec\'s own document, layer for layer', () => {
  // "examples/default-portrayal.style.json is THE normative default portrayal
  // … Clients rendering a feature source with no `style` MUST draw it as that
  // document describes, up to their own translation loss."
  const normative = JSON.parse(readFileSync(`${SPEC_REPO}/examples/default-portrayal.style.json`, 'utf8')) as { layers: StyleLayer[] };
  const drawn = defaultPortrayal('places');
  assert.equal(drawn.length, normative.layers.length);
  for (const [i, expected] of normative.layers.entries()) {
    const { source: _source, id, ...rest } = expected as Unknown & { id: string };
    const actual = drawn[i] as Unknown & { id: string };
    // Merge rule 1 namespaces the id; merge rule 2 replaces `source`.
    assert.equal(actual.id, `places-${id}`);
    const { id: _actualId, ...actualRest } = actual;
    assert.deepEqual(actualRest, rest, `layer ${id}`);
  }
});

test('a default portrayal is the same colours for every layer, and injects source-layer', () => {
  const first = defaultPortrayal('a');
  const second = defaultPortrayal('b');
  assert.deepEqual(
    first.map((l) => (l['paint'] as Unknown)),
    second.map((l) => (l['paint'] as Unknown)),
  );
  const tiled = defaultPortrayal('a', 'counties');
  assert.ok(tiled.every((l) => l['source-layer'] === 'counties'));
});

// --- the declared label boundary --------------------------------------------

test('a declared cng:label-boundary beats the text-field heuristic', () => {
  // "Clients … MUST prefer it to the `text-field` heuristic. Clients MUST
  // locate it by its id, and MUST NOT locate it by position or index."
  const layers: StyleLayer[] = [
    { id: 'water', type: 'fill' },
    { id: 'road-shield', type: 'symbol', layout: { 'icon-image': 'shield' } },
    { id: 'cng:label-boundary', type: 'symbol', layout: { visibility: 'none' } },
    { id: 'place-labels', type: 'symbol', layout: { 'text-field': ['get', 'name'] } },
  ];
  assert.equal(labelBoundary(layers), 2);
  assert.equal(labelBoundaryId(layers), 'cng:label-boundary');
  // Moving it proves the id, not the index, is what is read.
  const moved: StyleLayer[] = [layers[2] as StyleLayer, ...layers.filter((l) => l.id !== 'cng:label-boundary')];
  assert.equal(labelBoundary(moved), 0);
});
