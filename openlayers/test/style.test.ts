import { test } from 'node:test';
import assert from 'node:assert/strict';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import VectorTileSource from 'ol/source/VectorTile.js';
import MVT from 'ol/format/MVT.js';
import {
  resolveStyleLayers,
  mergePatch,
  applyLayerStyle,
  synthesizeGlStyle,
  defaultPortrayalGlLayers,
  DEFAULT_PORTRAYAL,
} from '../src/style.js';

test('resolveStyleLayers returns an empty style for a layer with no style field', async () => {
  const result = await resolveStyleLayers(undefined, undefined);
  assert.deepEqual(result.layers, []);
});

test('resolveStyleLayers uses inline layers as-is when there is no href', async () => {
  const result = await resolveStyleLayers(
    { layers: [{ id: 'a', type: 'circle', paint: { 'circle-color': 'red' } }] },
    undefined,
  );
  assert.equal(result.layers.length, 1);
  assert.equal(result.layers[0].id, 'a');
});

function stubFetch(doc: unknown): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, json: async () => doc })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

// --- RFC 7396 merge patch ---

test('mergePatch merges objects recursively, deletes on null, replaces arrays and scalars', () => {
  assert.deepEqual(mergePatch({ a: { b: 1, c: 2 }, d: 3 }, { a: { b: 9 } }), { a: { b: 9, c: 2 }, d: 3 });
  assert.deepEqual(mergePatch({ a: { b: 1, c: 2 } }, { a: { c: null } }), { a: { b: 1 } });
  assert.deepEqual(mergePatch({ a: [1, 2, 3] }, { a: [4] }), { a: [4] });
  assert.deepEqual(mergePatch({ a: 1 }, { a: 'x' }), { a: 'x' });
  assert.deepEqual(mergePatch({ a: 1 }, 'scalar'), 'scalar');
});

test('resolveStyleLayers merge-patches a referenced style layer by id, keeping the publisher\'s other properties', async () => {
  const restore = stubFetch({
    version: 8,
    layers: [
      { id: 'fill', type: 'fill', paint: { 'fill-color': '#ccc' } },
      {
        id: 'outline',
        type: 'line',
        layout: { 'line-join': 'round', 'line-cap': 'butt' },
        paint: { 'line-color': '#000', 'line-width': 2, 'line-dasharray': [2, 2] },
      },
    ],
  });

  try {
    const result = await resolveStyleLayers(
      {
        href: 'https://example.com/styles/outline.json',
        layers: [
          {
            id: 'outline',
            paint: { 'line-color': '#f2c200', 'line-dasharray': null },
            layout: { 'line-cap': 'round' },
          },
        ],
      },
      undefined,
    );

    assert.deepEqual(result.layers.map((l) => l.id), ['fill', 'outline']);
    const outline = result.layers.find((l) => l.id === 'outline') as {
      type?: string;
      layout?: Record<string, unknown>;
      paint?: Record<string, unknown>;
    };
    assert.equal(outline.type, 'line'); // untouched by the patch
    assert.equal(outline.paint!['line-color'], '#f2c200'); // changed
    assert.equal(outline.paint!['line-width'], 2); // every other paint property kept
    assert.equal('line-dasharray' in outline.paint!, false); // explicit null deletes
    assert.deepEqual(outline.layout, { 'line-join': 'round', 'line-cap': 'round' }); // merged, not replaced
  } finally {
    restore();
  }
});

test('resolveStyleLayers ignores an override whose id the referenced style does not contain', async () => {
  const restore = stubFetch({ version: 8, layers: [{ id: 'fill', type: 'fill' }] });
  try {
    const result = await resolveStyleLayers(
      { href: 'https://example.com/styles/base.json', layers: [{ id: 'label', type: 'symbol' }] },
      undefined,
    );
    assert.deepEqual(result.layers.map((l) => l.id), ['fill']); // not appended
    assert.match(result.warnings.join(' '), /"label" names an id the referenced style .* does not contain/);
  } finally {
    restore();
  }
});

test('resolveStyleLayers keeps every inline layer when there is no href (inline-only is the style, not an override)', async () => {
  const result = await resolveStyleLayers(
    { layers: [{ id: 'a', type: 'fill' }, { id: 'b', type: 'line' }] },
    undefined,
  );
  assert.deepEqual(result.layers.map((l) => l.id), ['a', 'b']);
  assert.deepEqual(result.warnings, []);
});

// --- default portrayal: the normative values ---

test('the default portrayal matches examples/default-portrayal.style.json', () => {
  assert.deepEqual(DEFAULT_PORTRAYAL, {
    fillColor: '#4a6f8a',
    fillOpacity: 0.35,
    outlineColor: '#2c4557',
    outlineWidth: 1,
    lineColor: '#2c4557',
    lineWidth: 1.5,
    circleColor: '#4a6f8a',
    circleRadius: 4,
    circleStrokeColor: '#ffffff',
    circleStrokeWidth: 1,
  });
});

test('defaultPortrayalGlLayers writes the normative four layers for a named source-layer', () => {
  const layers = defaultPortrayalGlLayers('buildings');
  assert.deepEqual(layers.map((l) => l.type), ['fill', 'line', 'line', 'circle']);
  assert.ok(layers.every((l) => l['source-layer'] === 'buildings' && l.source === 'data'));
  assert.deepEqual((layers[0].paint as Record<string, unknown>), {
    'fill-color': '#4a6f8a',
    'fill-opacity': 0.35,
  });
  assert.deepEqual((layers[3].paint as Record<string, unknown>), {
    'circle-color': '#4a6f8a',
    'circle-radius': 4,
    'circle-stroke-color': '#ffffff',
    'circle-stroke-width': 1,
  });
});

// --- tiled vector source with no style and no source_layers ---

test('a tiled vector source with no style and no source_layers is skipped, not silently defaulted', async () => {
  const olLayer = new VectorTileLayer({ source: new VectorTileSource({ url: 'https://e.com/{z}/{x}/{y}.pbf', format: new MVT() }) });
  await assert.rejects(
    () => applyLayerStyle(olLayer, { id: 'tiles', source: { type: 'pmtiles', href: 'https://e.com/a.pmtiles' } }, undefined, undefined),
    (err: Error & { cngStatus?: string }) => {
      assert.equal(err.cngStatus, 'skipped');
      assert.match(err.message, /no "style" and no "source_layers"/);
      return true;
    },
  );
});

test('a style filtered empty by source_layers warns instead of substituting a default', async () => {
  const olLayer = new VectorTileLayer({ source: new VectorTileSource({ url: 'https://e.com/{z}/{x}/{y}.pbf', format: new MVT() }) });
  const warnings = await applyLayerStyle(
    olLayer,
    {
      id: 'tiles',
      source: { type: 'pmtiles', href: 'https://e.com/a.pmtiles', source_layers: ['roads'] },
      style: { layers: [{ id: 'water', type: 'fill', 'source-layer': 'water' }] },
    },
    undefined,
    ['roads'],
  );
  assert.match(warnings.join(' '), /approximated — none of the style's 1 style layer\(s\) bind/);
  assert.match(warnings.join(' '), /NOT substituted/);
});

// --- font-faces reach the synthetic style ---

test('font-faces read off a referenced style document reach the synthetic style handed to OL', async () => {
  const fontFaces = [{ 'font-family': 'Inter', 'font-url': 'https://example.com/inter.ttf' }];
  const restore = stubFetch({
    version: 8,
    layers: [{ id: 'a', type: 'symbol', source: 'data' }],
    'font-faces': fontFaces,
  });
  try {
    const resolved = await resolveStyleLayers({ href: 'https://example.com/s.json' }, undefined);
    assert.deepEqual(resolved.fontFaces, fontFaces);

    const glStyle = synthesizeGlStyle('pts', resolved.layers, false, resolved);
    assert.deepEqual(glStyle['font-faces'], fontFaces);
    assert.deepEqual(glStyle.layers!.map((l) => l.id), ['pts:a']);
    assert.ok(glStyle.layers!.every((l) => l.source === 'data'));
  } finally {
    restore();
  }
});

test('synthesizeGlStyle omits font-faces when the style document has none', () => {
  const glStyle = synthesizeGlStyle('x', [{ id: 'a', type: 'fill' }], true);
  assert.equal('font-faces' in glStyle, false);
  assert.deepEqual(glStyle.sources, { data: { type: 'vector' } });
});

test('resolveStyleLayers resolves a relative sprite href against the referenced style document URL', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({ version: 8, layers: [], sprite: 'sprites/sheet' }),
  })) as unknown as typeof fetch;

  try {
    const result = await resolveStyleLayers({ href: 'https://example.com/styles/base.json' }, undefined);
    assert.equal(result.sprite, 'https://example.com/styles/sprites/sheet');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- a style layer naming no source-layer survives a source_layers restriction ---

test('a style layer with no source-layer at all is kept under a source_layers restriction', async () => {
  const olLayer = new VectorTileLayer({ source: new VectorTileSource({ url: 'https://e.com/{z}/{x}/{y}.pbf', format: new MVT() }) });
  const warnings = await applyLayerStyle(
    olLayer,
    {
      id: 'tiles',
      source: { type: 'pmtiles', href: 'https://e.com/a.pmtiles', source_layers: ['roads'] },
      // The only layer names no source-layer: were the restriction read as
      // "every style layer must name one of these", this would bind
      // nothing and the map would go blank.
      style: { layers: [{ id: 'everything', type: 'fill', paint: { 'fill-color': '#ccc' } }] },
    },
    undefined,
    ['roads'],
  );
  assert.equal(warnings.join(' ').includes('bind to a source-layer this source offers'), false);
  assert.ok(olLayer.getStyle(), 'a style function was installed, so the layer draws');
});

test('source_layers reports how many of the stylesheet\'s layers it left unbound', async () => {
  const olLayer = new VectorTileLayer({ source: new VectorTileSource({ url: 'https://e.com/{z}/{x}/{y}.pbf', format: new MVT() }) });
  const warnings = await applyLayerStyle(
    olLayer,
    {
      id: 'tiles',
      source: { type: 'pmtiles', href: 'https://e.com/a.pmtiles', source_layers: ['roads'] },
      style: {
        layers: [
          { id: 'roads', type: 'line', 'source-layer': 'roads' },
          { id: 'unbound-1', type: 'fill', 'source-layer': 'water' },
          { id: 'unbound-2', type: 'fill', 'source-layer': 'buildings' },
          { id: 'no-source-layer', type: 'fill' },
        ],
      },
    },
    undefined,
    ['roads'],
  );
  assert.match(warnings.join(' '), /"source_layers" left 2 of the stylesheet's 4 style layer\(s\) unbound/);
  assert.match(warnings.join(' '), /the restriction, not the style, is why/);
});

test('no unbound report when source_layers leaves every style layer bound', async () => {
  const olLayer = new VectorTileLayer({ source: new VectorTileSource({ url: 'https://e.com/{z}/{x}/{y}.pbf', format: new MVT() }) });
  const warnings = await applyLayerStyle(
    olLayer,
    {
      id: 'tiles',
      source: { type: 'pmtiles', href: 'https://e.com/a.pmtiles', source_layers: ['roads'] },
      style: { layers: [{ id: 'roads', type: 'line', 'source-layer': 'roads' }, { id: 'all', type: 'fill' }] },
    },
    undefined,
    ['roads'],
  );
  assert.equal(warnings.join(' ').includes('unbound'), false);
});
