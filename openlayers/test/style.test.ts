import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveStyleLayers } from '../src/style.js';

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

test('resolveStyleLayers patches a referenced style: matching ids replace in place, others append', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    assert.equal(url, 'https://example.com/styles/outline.json');
    return {
      ok: true,
      json: async () => ({
        version: 8,
        layers: [
          { id: 'fill', type: 'fill', paint: { 'fill-color': '#ccc' } },
          { id: 'outline', type: 'line', paint: { 'line-color': '#000' } },
        ],
      }),
    };
  }) as unknown as typeof fetch;

  try {
    const result = await resolveStyleLayers(
      {
        href: 'https://example.com/styles/outline.json',
        layers: [
          { id: 'outline', type: 'line', paint: { 'line-color': '#f2c200' } }, // replaces
          { id: 'label', type: 'symbol' }, // appended
        ],
      },
      undefined,
    );

    assert.equal(result.layers.length, 3);
    assert.deepEqual(
      result.layers.map((l) => l.id),
      ['fill', 'outline', 'label'],
    );
    const outline = result.layers.find((l) => l.id === 'outline') as { paint?: { 'line-color'?: string } };
    assert.equal(outline.paint?.['line-color'], '#f2c200');
  } finally {
    globalThis.fetch = originalFetch;
  }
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
