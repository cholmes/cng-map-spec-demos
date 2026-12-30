import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSourceLayerWithAlternates } from '../src/sources/index.js';
import type { Source } from '../src/types.js';

test('buildSourceLayerWithAlternates uses the containing source when it builds successfully', async () => {
  const source: Source = { type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.png' };
  const result = await buildSourceLayerWithAlternates(source, { projection: 'EPSG:3857' }, (s) => s);
  assert.equal(result.isData, false);
});

test('buildSourceLayerWithAlternates falls through to an alternate when the containing source fails to build', async () => {
  const source: Source = {
    // Deliberately malformed to force buildSourceLayer to throw synchronously.
    type: 'wms',
    href: 'https://wms.example.com/wms',
    layers: undefined as unknown as string[],
    alternates: [{ type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.png' }],
  };
  const result = await buildSourceLayerWithAlternates(source, { projection: 'EPSG:3857' }, (s) => s);
  assert.equal(result.isData, false);
});

test('buildSourceLayerWithAlternates throws with every attempt reported when all candidates fail', async () => {
  const source: Source = {
    type: 'wms',
    href: 'https://wms.example.com/wms',
    layers: undefined as unknown as string[],
    alternates: [{ type: 'wmts', href: 'https://wmts.example.com/wmts', layer: undefined as unknown as string }],
  };
  await assert.rejects(
    () => buildSourceLayerWithAlternates(source, { projection: 'EPSG:3857' }, (s) => s),
    /no usable source or alternate \(tried 2\)/,
  );
});
