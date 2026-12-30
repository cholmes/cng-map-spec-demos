import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryThumbnailStore, openThumbnailStore } from '../src/index.ts';

const URI = 'data:image/webp;base64,UklGRhQAAABXRUJQVlA4TAcAAAAvAAAAAA==';

test('the memory store round-trips, overwrites and removes', async () => {
  const store = memoryThumbnailStore();
  assert.equal(await store.get('a'), undefined);
  await store.put('a', URI);
  assert.equal(await store.get('a'), URI);
  await store.put('a', `${URI}2`);
  assert.equal(await store.get('a'), `${URI}2`);
  await store.remove('a');
  assert.equal(await store.get('a'), undefined);
});

test('removing an absent id is not an error', async () => {
  await memoryThumbnailStore().remove('never-stored');
});

test('openThumbnailStore works where there is no IndexedDB or localStorage', async () => {
  // node has neither, so this exercises the final fallback end to end.
  const store = openThumbnailStore();
  await store.put('map-1', URI);
  assert.equal(await store.get('map-1'), URI);
  await store.remove('map-1');
  assert.equal(await store.get('map-1'), undefined);
});
