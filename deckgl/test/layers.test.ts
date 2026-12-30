import { describe, expect, it } from 'vitest';
import type { Feature } from 'geojson';

import { cachedSelectFeatures, layerActiveAtZoom } from '../src/layers.js';
import { translateStyleLayer } from '../src/style/translate.js';
import type { MapLibreStyleLayer } from '../src/types.js';

const T = (layer: MapLibreStyleLayer, layerId = 'L') => translateStyleLayer(layer, { layerId });

const poly = (name: string): Feature => ({
  type: 'Feature',
  properties: { name },
  geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }
});

const point = (name: string): Feature => ({
  type: 'Feature',
  properties: { name },
  geometry: { type: 'Point', coordinates: [0, 0] }
});

/**
 * These are performance tests dressed as identity tests. deck.gl regenerates
 * every attribute of a layer — polygon tessellation included — when `data` is
 * not reference-equal to the previous render's, so handing back the same
 * array is the difference between a zoom gesture costing microseconds and
 * costing seconds.
 */
describe('cachedSelectFeatures', () => {
  it('returns the identical array when nothing about the selection changed', () => {
    const source = [poly('a'), poly('b'), point('c')];
    const t = T({ id: 'f', type: 'fill' });
    const first = cachedSelectFeatures(source, t, 4);
    const second = cachedSelectFeatures(source, t, 4);
    expect(second).toBe(first);
    expect(first.map((f) => f.properties!.name)).toEqual(['a', 'b']);
  });

  it('keeps the identity across zoom buckets when the filter is zoom-free', () => {
    const source = [poly('a'), poly('b')];
    const t = T({ id: 'f', type: 'fill', filter: ['==', ['get', 'name'], 'a'] });
    expect(cachedSelectFeatures(source, t, 12)).toBe(cachedSelectFeatures(source, t, 4));
  });

  it('re-selects when a zoom-dependent filter crosses a bucket', () => {
    const source = [poly('a'), poly('b')];
    const t = T({ id: 'f', type: 'fill', filter: ['>', ['zoom'], 8] });
    expect(t.filterZoomDependent).toBe(true);
    expect(cachedSelectFeatures(source, t, 4)).toHaveLength(0);
    expect(cachedSelectFeatures(source, t, 10)).toHaveLength(2);
  });

  it('still hands back the old array when a zoom-dependent filter picks the same features', () => {
    const source = [poly('a'), poly('b')];
    const t = T({ id: 'f', type: 'fill', filter: ['>', ['zoom'], 8] });
    const at10 = cachedSelectFeatures(source, t, 10);
    expect(cachedSelectFeatures(source, t, 11)).toBe(at10);
  });

  it('keys the cache per style layer, not per source', () => {
    const source = [poly('a'), point('b')];
    const fill = T({ id: 'f', type: 'fill' });
    const circle = T({ id: 'c', type: 'circle' });
    expect(cachedSelectFeatures(source, fill, 4).map((f) => f.properties!.name)).toEqual(['a']);
    expect(cachedSelectFeatures(source, circle, 4).map((f) => f.properties!.name)).toEqual(['b']);
  });

  it('applies a source-layer prefilter inside the cached selection', () => {
    const a = poly('a');
    const b = poly('b');
    const t = T({ id: 'f', type: 'fill' });
    const only = cachedSelectFeatures([a, b], t, 4, (f) => f.properties!.name === 'a');
    expect(only).toEqual([a]);
  });

  it('separate source arrays get separate caches', () => {
    const t = T({ id: 'f', type: 'fill' });
    const one = cachedSelectFeatures([poly('a')], t, 4);
    const two = cachedSelectFeatures([poly('a'), poly('b')], t, 4);
    expect(two).not.toBe(one);
    expect(two).toHaveLength(2);
  });
});

describe('layerActiveAtZoom', () => {
  it('is minzoom-inclusive and maxzoom-exclusive', () => {
    const layer = { id: 'l', source: { type: 'geojson' }, minzoom: 4, maxzoom: 8 } as never;
    expect(layerActiveAtZoom(layer, 4)).toBe(true);
    expect(layerActiveAtZoom(layer, 7.99)).toBe(true);
    expect(layerActiveAtZoom(layer, 8)).toBe(false);
  });
});
