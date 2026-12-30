import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getBaseUrl, resolveHref } from '../src/resolve.js';
import type { MapDocument } from '../src/types.js';

test('resolveHref passes through absolute URLs unchanged', () => {
  assert.equal(resolveHref('https://example.com/a.json', 'https://other.com/b.json'), 'https://example.com/a.json');
});

test('resolveHref resolves a relative href against the base', () => {
  assert.equal(resolveHref('styles/outline.json', 'https://example.com/maps/x.map.json'), 'https://example.com/maps/styles/outline.json');
  assert.equal(resolveHref('../data/a.pmtiles', 'https://example.com/maps/x.map.json'), 'https://example.com/data/a.pmtiles');
});

test('resolveHref passes a relative href through unresolved when there is no base', () => {
  assert.equal(resolveHref('a.json', undefined), 'a.json');
});

test('resolveHref returns undefined/empty input unchanged', () => {
  assert.equal(resolveHref(undefined, 'https://example.com/x.map.json'), undefined);
});

test('getBaseUrl prefers the self link over the retrieval URL', () => {
  const doc: MapDocument = {
    map_version: '0.1.0',
    type: 'Map',
    title: 't',
    links: [{ href: 'https://canonical.example.com/x.map.json', rel: 'self' }],
  };
  assert.equal(getBaseUrl(doc, 'https://cdn.example.com/cache/x.map.json'), 'https://canonical.example.com/x.map.json');
});

test('getBaseUrl falls back to the retrieval URL with no self link', () => {
  const doc: MapDocument = { map_version: '0.1.0', type: 'Map', title: 't' };
  assert.equal(getBaseUrl(doc, 'https://cdn.example.com/cache/x.map.json'), 'https://cdn.example.com/cache/x.map.json');
});

test('getBaseUrl is undefined for a document with neither', () => {
  const doc: MapDocument = { map_version: '0.1.0', type: 'Map', title: 't' };
  assert.equal(getBaseUrl(doc, undefined), undefined);
});
