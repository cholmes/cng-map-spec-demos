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

test('fast tile preference: a portolan-sdi.org tilejson alternate is preferred over a readable canonical pmtiles', async () => {
  const fetched: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    if (url === 'https://tiles.portolan-sdi.org/meta.json') {
      return new Response(
        JSON.stringify({
          tiles: ['https://tiles.portolan-sdi.org/{z}/{x}/{y}.mvt'],
          vector_layers: [{ id: 'roads' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    const source: Source = {
      type: 'pmtiles',
      href: 'https://archive.example.com/data.pmtiles',
      alternates: [{ type: 'tilejson', href: 'https://tiles.portolan-sdi.org/meta.json' }],
    };
    const result = await buildSourceLayerWithAlternates(source, { projection: 'EPSG:3857' }, (s) => s);
    assert.equal(result.isData, true);
    assert.deepEqual(result.sourceLayers, ['roads']);
    assert.ok(
      result.warnings.some((w) => w.includes('fast tile host') && w.includes('tiles.portolan-sdi.org')),
      `expected a fast tile preference note, got: ${JSON.stringify(result.warnings)}`,
    );
    assert.ok(
      !result.warnings.some((w) => w.includes('failed')),
      'preferring a fast tile delivery must not be reported as a failure fallback',
    );
    assert.ok(
      !fetched.some((u) => u.includes('data.pmtiles')),
      'the canonical pmtiles delivery must not be contacted when a fast tile delivery renders',
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('fast tile preference: a non-portolan tilejson alternate is not preferred over the canonical delivery', async () => {
  const fetched: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetched.push(String(input instanceof Request ? input.url : input));
    throw new Error('no fetch expected');
  }) as typeof fetch;
  try {
    const source: Source = {
      type: 'xyz',
      href: 'https://tiles.example.com/{z}/{x}/{y}.png',
      alternates: [{ type: 'tilejson', href: 'https://tiles.example.org/meta.json' }],
    };
    const result = await buildSourceLayerWithAlternates(source, { projection: 'EPSG:3857' }, (s) => s);
    assert.equal(result.isData, false);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(fetched, [], 'the canonical xyz delivery builds lazily; the alternate must not be contacted');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('fast tile preference: behavior and fallback wording are unchanged with no fast tile delivery', async () => {
  const source: Source = {
    // Deliberately malformed to force buildSourceLayer to throw synchronously.
    type: 'wms',
    href: 'https://wms.example.com/wms',
    layers: undefined as unknown as string[],
    alternates: [{ type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.png' }],
  };
  const result = await buildSourceLayerWithAlternates(source, { projection: 'EPSG:3857' }, (s) => s);
  assert.equal(result.isData, false);
  assert.ok(
    result.warnings.some((w) => w.startsWith('used alternate #1 (xyz) after 1 earlier candidate(s) failed')),
    `expected the unchanged fallback wording, got: ${JSON.stringify(result.warnings)}`,
  );
});

test('fast tile preference: fastTileHosts is configurable via the build context', async () => {
  const source: Source = {
    type: 'xyz',
    href: 'https://tiles.example.com/{z}/{x}/{y}.png',
    alternates: [{ type: 'xyz', href: 'https://fast.example.org/{z}/{x}/{y}.png' }],
  };
  const result = await buildSourceLayerWithAlternates(
    source,
    { projection: 'EPSG:3857', fastTileHosts: ['example.org'] },
    (s) => s,
  );
  assert.equal(result.isData, false);
  assert.ok(
    result.warnings.some((w) => w.includes('fast.example.org') && w.includes('fast tile host')),
    `expected a fast tile preference note, got: ${JSON.stringify(result.warnings)}`,
  );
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
