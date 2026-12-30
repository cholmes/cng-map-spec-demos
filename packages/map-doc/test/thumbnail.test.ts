import assert from 'node:assert/strict';
import test from 'node:test';
import { absolutizeMap, isDataThumbnail, isSuspectThumbnail, mapToStacItem, THUMBNAIL_MIN_BYTES, unresolvedReferences, validateMapDocument } from '../src/index.ts';
import type { MapDocument } from '../src/index.ts';

const TINY = 'data:image/webp;base64,UklGRhQAAABXRUJQVlA4TAcAAAAvAAAAAA==';

const base = (thumbnail?: string): MapDocument => ({
  map_version: '0.1.0',
  type: 'Map',
  id: 'thumbs',
  title: 'Thumbnails',
  ...(thumbnail ? { thumbnail } : {}),
  layers: [],
});

test('a data-URI thumbnail validates', () => {
  const result = validateMapDocument(base(TINY));
  assert.equal(result.valid, true);
  assert.deepEqual(result.warnings.filter((w) => w.path === 'thumbnail'), []);
});

test('a data URI that is not an image is an error', () => {
  const result = validateMapDocument(base('data:text/plain;base64,aGk='));
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.path === 'thumbnail'));
});

test('a data URI past tens of kilobytes is a warning, not an error', () => {
  const result = validateMapDocument(base(`data:image/jpeg;base64,${'A'.repeat(200_000)}`));
  assert.equal(result.valid, true);
  assert.ok(result.warnings.some((w) => w.path === 'thumbnail' && /tens of kilobytes/.test(w.message)));
});

test('an empty thumbnail is an error', () => {
  assert.equal(validateMapDocument({ ...base(), thumbnail: '' }).valid, false);
});

test('a relative thumbnail absolutizes against the document', () => {
  const doc = { ...base('thumbs/map.webp'), links: [{ href: 'https://maps.example.com/a.map.json', rel: 'self' }] };
  assert.equal(absolutizeMap(doc).thumbnail, 'https://maps.example.com/thumbs/map.webp');
});

test('a data URI survives absolutize untouched', () => {
  assert.equal(absolutizeMap(base(TINY)).thumbnail, TINY);
  assert.deepEqual(unresolvedReferences(absolutizeMap(base(TINY))), []);
});

test('a relative thumbnail with no base is reported unresolved', () => {
  assert.deepEqual(unresolvedReferences(absolutizeMap(base('thumbs/map.webp'))), ['thumbnail: thumbs/map.webp']);
});

test('a fetchable thumbnail becomes a STAC asset; a data URI does not', () => {
  const hosted = mapToStacItem({ ...base('https://maps.example.com/t.webp') }, { mapHref: 'https://maps.example.com/a.map.json' });
  assert.equal((hosted.assets as Record<string, { href: string }>)['thumbnail']?.href, 'https://maps.example.com/t.webp');
  const inline = mapToStacItem(base(TINY), { mapHref: 'https://maps.example.com/a.map.json' });
  assert.equal((inline.assets as Record<string, unknown>)['thumbnail'], undefined);
});

test('isDataThumbnail tells the two apart', () => {
  assert.equal(isDataThumbnail(TINY), true);
  assert.equal(isDataThumbnail('https://maps.example.com/t.webp'), false);
  assert.equal(isDataThumbnail(undefined), false);
});

test('a near-blank data URI is suspect; a real one is not', () => {
  assert.equal(isSuspectThumbnail(TINY), true);
  assert.equal(isSuspectThumbnail(`data:image/webp;base64,${'A'.repeat(THUMBNAIL_MIN_BYTES)}`), false);
});

test('a fetchable URL and a missing thumbnail are never suspect', () => {
  assert.equal(isSuspectThumbnail('https://maps.example.com/t.webp'), false);
  assert.equal(isSuspectThumbnail(undefined), false);
});
