import { describe, expect, it } from 'vitest';
import type { Feature } from 'geojson';

import {
  buildDeckLayers,
  cachedSelectFeatures,
  layerActiveAtZoom,
  prepareStyleLayers,
  type PreparedLayer
} from '../src/layers.js';
import type { MapLayer } from '../src/types.js';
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

/**
 * Regression: counties.map.json's second layer ("Counties named 'Washington'",
 * `visible: false` in the document) drew nothing when toggled visible. The
 * Layer Object's `visible` was baked into every translated style layer's
 * `visible`, which `activeAtZoom` checks; `setLayerVisible` only flips
 * `PreparedLayer.visible`, so the baked-in false stuck forever.
 */
describe('a layer that starts visible:false and is toggled on', () => {
  const mapLayer = {
    id: 'counties-large-only',
    visible: false,
    source: { type: 'flatgeobuf', href: 'https://example.com/x.fgb' }
  } as unknown as MapLayer;
  const styleLayer: MapLibreStyleLayer = {
    id: 'picked',
    type: 'fill',
    filter: ['==', ['get', 'name'], 'Washington'],
    paint: { 'fill-color': '#d9664e' }
  };

  it('prepareStyleLayers does not bake the Layer Object visible into style layers', () => {
    const [t] = prepareStyleLayers(mapLayer, [styleLayer]);
    expect(t!.visible).toBe(true); // only layout.visibility:'none' may clear this
  });

  it('still honours layout visibility none', () => {
    const [t] = prepareStyleLayers(mapLayer, [{ ...styleLayer, layout: { visibility: 'none' } }]);
    expect(t!.visible).toBe(false);
  });

  it('draws once the PreparedLayer is toggled visible, and the filter selects', () => {
    const prepared: PreparedLayer = {
      layer: mapLayer,
      resolved: {
        kind: 'features',
        data: { features: [poly('Washington'), poly('Lincoln')], diagnostics: [] }
      },
      styleLayers: prepareStyleLayers(mapLayer, [styleLayer]),
      visible: true // the user toggle
    };
    const layers = buildDeckLayers([prepared], { zoom: 4, interleaved: false });
    expect(layers).toHaveLength(1);
    const data = (layers[0]!.props as { data: Feature[] }).data;
    expect(data.map((f) => f.properties!.name)).toEqual(['Washington']);
  });

  it('draws nothing while the PreparedLayer stays hidden', () => {
    const prepared: PreparedLayer = {
      layer: mapLayer,
      resolved: { kind: 'features', data: { features: [poly('Washington')], diagnostics: [] } },
      styleLayers: prepareStyleLayers(mapLayer, [styleLayer]),
      visible: false
    };
    expect(buildDeckLayers([prepared], { zoom: 4, interleaved: false })).toHaveLength(0);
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
