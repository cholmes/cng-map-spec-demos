import assert from 'node:assert/strict';
import test from 'node:test';
import { FLY_MAX_DURATION_MS, planCameraTransition, viewDeltaNegligible } from '../src/index.ts';
import type { ResolvedView } from '../src/index.ts';

const venice: ResolvedView = { center: [12.3155, 45.4408], zoom: 13 };
const namibia: ResolvedView = { center: [15.4, -24.7], zoom: 9 };

test('opening a document from another view flies', () => {
  assert.equal(planCameraTransition(venice, namibia, {}), 'fly');
});

test('the world default is a real departure point: a fresh page still flies in', () => {
  const world: ResolvedView = { center: [0, 20], zoom: 1 };
  assert.equal(planCameraTransition(world, venice, {}), 'fly');
});

test('no current view at all places the camera', () => {
  assert.equal(planCameraTransition(undefined, venice, {}), 'jump');
});

test('prefers-reduced-motion places the camera', () => {
  assert.equal(planCameraTransition(venice, namibia, { reducedMotion: true }), 'jump');
});

test('a negligible delta places the camera instead of stuttering', () => {
  const nudged: ResolvedView = { center: [12.3155001, 45.4408001], zoom: 13.001 };
  assert.equal(planCameraTransition(venice, nudged, {}), 'jump');
  assert.ok(viewDeltaNegligible(venice, nudged));
});

test('an unresolvable fit target still flies: fitBounds knows its own way', () => {
  assert.equal(planCameraTransition(venice, undefined, {}), 'fly');
});

test('a bearing or pitch change alone is a visible move', () => {
  assert.equal(planCameraTransition(venice, { ...venice, bearing: 30 }, {}), 'fly');
  assert.equal(planCameraTransition(venice, { ...venice, pitch: 45 }, {}), 'fly');
  // North spelled two ways is no move at all.
  assert.ok(viewDeltaNegligible({ ...venice, bearing: 359.9 }, { ...venice, bearing: 0 }));
});

test('a small center shift is negligible at world zoom but a move when zoomed in', () => {
  const a: ResolvedView = { center: [10, 10], zoom: 1 };
  const b: ResolvedView = { center: [10.05, 10], zoom: 1 };
  assert.ok(viewDeltaNegligible(a, b));
  assert.ok(!viewDeltaNegligible({ ...a, zoom: 14 }, { ...b, zoom: 14 }));
});

test('flights are capped, not endless', () => {
  assert.ok(FLY_MAX_DURATION_MS > 0 && FLY_MAX_DURATION_MS <= 5000);
});
