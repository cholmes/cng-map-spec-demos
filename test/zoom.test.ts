import { test } from 'node:test';
import assert from 'node:assert/strict';
import { specMinZoomToOl, specMaxZoomToOl, specExtentZoomToOlView, resolutionAtZoom } from '../src/zoom.js';

test('specMinZoomToOl nudges below the spec value so zoom === minzoom stays visible under OL exclusive-min semantics', () => {
  const olMin = specMinZoomToOl(10)!;
  assert.ok(olMin < 10);
  assert.ok(10 > olMin); // OL visibility test: zoom > olMinZoom
});

test('specMaxZoomToOl nudges below the spec value so zoom === maxzoom becomes invisible under OL inclusive-max semantics', () => {
  const olMax = specMaxZoomToOl(14)!;
  assert.ok(olMax < 14);
  assert.ok(!(14 <= olMax)); // OL visibility test: zoom <= olMaxZoom -> false at zoom===14
  assert.ok(13.999999 <= olMax || olMax > 13.9); // just below 14 is still visible
});

test('specMinZoomToOl/specMaxZoomToOl pass through undefined', () => {
  assert.equal(specMinZoomToOl(undefined), undefined);
  assert.equal(specMaxZoomToOl(undefined), undefined);
});

test('specExtentZoomToOlView passes extent.zoom_range through unchanged (both inclusive on both sides)', () => {
  assert.deepEqual(specExtentZoomToOlView({ zoom_range: [7, 16] }), { minZoom: 7, maxZoom: 16 });
  assert.deepEqual(specExtentZoomToOlView(undefined), { minZoom: undefined, maxZoom: undefined });
  assert.deepEqual(specExtentZoomToOlView({}), { minZoom: undefined, maxZoom: undefined });
});

test('specExtentZoomToOlView reads the 0.1.0 minzoom/maxzoom spelling as a legacy alias', () => {
  assert.deepEqual(specExtentZoomToOlView({ minzoom: 7, maxzoom: 16 }), { minZoom: 7, maxZoom: 16 });
  assert.deepEqual(specExtentZoomToOlView({ maxzoom: 12 }), { minZoom: undefined, maxZoom: 12 });
});

test('specExtentZoomToOlView: zoom_range wins over the legacy spelling when both are present', () => {
  assert.deepEqual(specExtentZoomToOlView({ zoom_range: [3, 10], minzoom: 7, maxzoom: 16 }), { minZoom: 3, maxZoom: 10 });
});

test('resolutionAtZoom matches the spec inline-profile conversion formula at the equator', () => {
  // resolution = 156543.03392 * cos(lat) / 2^zoom
  assert.ok(Math.abs(resolutionAtZoom(0, 0) - 156543.03392804097) < 1e-6);
  assert.ok(Math.abs(resolutionAtZoom(1, 0) - 156543.03392804097 / 2) < 1e-6);
});

test('resolutionAtZoom scales down away from the equator (cos(lat) factor)', () => {
  const atEquator = resolutionAtZoom(10, 0);
  const at60 = resolutionAtZoom(10, 60);
  assert.ok(at60 < atEquator);
  assert.ok(Math.abs(at60 - atEquator * Math.cos((60 * Math.PI) / 180)) < 1e-6);
});
