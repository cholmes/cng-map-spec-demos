import { describe, expect, it } from 'vitest';
import {
  activeAtZoom,
  attributeTriggers,
  DROPPED_PROPERTIES,
  GEOMETRY_FOR_TYPE,
  materialize,
  translateStyleLayer
} from '../src/style/translate.js';
import { defaultPortrayal } from '../src/style/defaults.js';
import type { MapLibreStyleLayer } from '../src/types.js';

const T = (layer: MapLibreStyleLayer, opts: Partial<Parameters<typeof translateStyleLayer>[1]> = {}) =>
  translateStyleLayer(layer, { layerId: 'L', ...opts });

const feature = (properties: Record<string, unknown>, type = 'Point') => ({
  properties,
  geometry: { type }
});

describe('id namespacing (merge rule 1)', () => {
  it('namespaces the style layer id with the Layer Object id', () => {
    const t = T({ id: 'circles', type: 'circle' });
    expect(t.id).toBe('L:circles');
    expect(t.styleLayerId).toBe('circles');
  });
});

describe('fill', () => {
  it('maps fill-color and fill-opacity into one RGBA accessor', () => {
    const t = T({
      id: 'f',
      type: 'fill',
      paint: { 'fill-color': '#ff0000', 'fill-opacity': 0.5 }
    });
    const props = materialize(t, 10);
    expect(props.filled).toBe(true);
    expect(props.getFillColor).toEqual([255, 0, 0, 128]);
    expect(props.stroked).toBe(false);
  });

  it('folds Layer opacity into the alpha channel', () => {
    const t = T({ id: 'f', type: 'fill', paint: { 'fill-color': '#ff0000' } }, { opacity: 0.5 });
    expect(materialize(t, 10).getFillColor).toEqual([255, 0, 0, 128]);
    expect(t.diagnostics.some((d) => d.construct === 'opacity')).toBe(true);
  });

  it('multiplies Layer opacity with fill-opacity', () => {
    const t = T(
      { id: 'f', type: 'fill', paint: { 'fill-color': '#ff0000', 'fill-opacity': 0.5 } },
      { opacity: 0.5 }
    );
    expect(materialize(t, 10).getFillColor).toEqual([255, 0, 0, 64]);
  });

  it('emits an accessor when the colour is data-driven', () => {
    const t = T({
      id: 'f',
      type: 'fill',
      paint: { 'fill-color': ['match', ['get', 'k'], 'a', '#ff0000', '#0000ff'] }
    });
    const getFillColor = materialize(t, 10).getFillColor as (f: unknown) => number[];
    expect(typeof getFillColor).toBe('function');
    expect(getFillColor(feature({ k: 'a' }))).toEqual([255, 0, 0, 255]);
    expect(getFillColor(feature({ k: 'z' }))).toEqual([0, 0, 255, 255]);
  });

  it('turns fill-outline-color into a 1px stroke and says so', () => {
    const t = T({
      id: 'f',
      type: 'fill',
      paint: { 'fill-color': '#fff', 'fill-outline-color': '#000' }
    });
    const props = materialize(t, 10);
    expect(props.stroked).toBe(true);
    expect(props.getLineWidth).toBe(1);
    expect(t.diagnostics.find((d) => d.construct === 'fill-outline-color')?.kind).toBe(
      'approximated'
    );
  });

  it('reports dropped paint properties', () => {
    const t = T({ id: 'f', type: 'fill', paint: { 'fill-pattern': 'hatch', 'fill-translate': [1, 1] } });
    // A discarded paint property leaves the layer drawn but not as authored,
    // which is `approximated` in the spec's closed status vocabulary.
    const dropped = t.diagnostics.filter((d) => d.kind === 'approximated').map((d) => d.construct);
    expect(dropped).toContain('fill-pattern');
    expect(dropped).toContain('fill-translate');
  });
});

describe('line', () => {
  it('maps width to pixels', () => {
    const t = T({ id: 'l', type: 'line', paint: { 'line-width': 3, 'line-color': '#123456' } });
    const props = materialize(t, 10);
    expect(props.lineWidthUnits).toBe('pixels');
    expect(props.getLineWidth).toBe(3);
    expect(props.filled).toBe(false);
    expect(props.stroked).toBe(true);
  });

  it('re-evaluates a zoom-dependent width at the bound zoom', () => {
    const t = T({
      id: 'l',
      type: 'line',
      paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 0, 1, 20, 21] }
    });
    expect(t.zoomDependent).toBe(true);
    expect(materialize(t, 0).getLineWidth).toBe(1);
    expect(materialize(t, 10).getLineWidth).toBeCloseTo(11);
  });

  it('scales line-dasharray by the line width and requests PathStyleExtension', () => {
    const t = T({
      id: 'l',
      type: 'line',
      paint: { 'line-width': 4, 'line-dasharray': [2, 1] }
    });
    expect(t.needs).toContain('path-style');
    expect(t.extensionProps.dash).toBe(true);
    // Neither the dash pattern nor the width varies per feature, so this
    // collapses to a constant prop rather than an accessor.
    expect(materialize(t, 10).getDashArray).toEqual([8, 4]);
    expect(t.diagnostics.some((d) => d.construct === 'line-dasharray')).toBe(true);
  });

  it('emits a dash accessor when the width is data-driven', () => {
    const t = T({
      id: 'l',
      type: 'line',
      paint: { 'line-width': ['get', 'w'], 'line-dasharray': [2, 1] }
    });
    const getDashArray = materialize(t, 10).getDashArray as (f: unknown) => number[];
    expect(typeof getDashArray).toBe('function');
    expect(getDashArray(feature({ w: 4 }))).toEqual([8, 4]);
  });

  it('maps round caps and joins, and flags square/bevel', () => {
    const round = T({ id: 'l', type: 'line', layout: { 'line-cap': 'round', 'line-join': 'round' } });
    expect(materialize(round, 10).lineCapRounded).toBe(true);
    expect(materialize(round, 10).lineJointRounded).toBe(true);

    const square = T({ id: 'l', type: 'line', layout: { 'line-cap': 'square', 'line-join': 'bevel' } });
    const constructs = square.diagnostics.map((d) => d.construct);
    expect(constructs).toContain('line-cap');
    expect(constructs).toContain('line-join');
  });

  it('draws polygon rings as well as linestrings', () => {
    expect(GEOMETRY_FOR_TYPE.line).toContain('Polygon');
    expect(GEOMETRY_FOR_TYPE.line).toContain('LineString');
  });
});

describe('circle', () => {
  it('maps radius and stroke to pixel units', () => {
    const t = T({
      id: 'c',
      type: 'circle',
      paint: {
        'circle-color': '#D9664E',
        'circle-radius': 6,
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 1.5
      }
    });
    const props = materialize(t, 10);
    expect(props.pointType).toBe('circle');
    expect(props.pointRadiusUnits).toBe('pixels');
    expect(props.getPointRadius).toBe(6);
    expect(props.getFillColor).toEqual([217, 102, 78, 255]);
    expect(props.getLineColor).toEqual([255, 255, 255, 255]);
    expect(props.getLineWidth).toBe(1.5);
  });

  it('only draws point geometries', () => {
    expect(T({ id: 'c', type: 'circle' }).geometryTypes).toEqual(['Point', 'MultiPoint']);
  });
});

describe('fill-extrusion', () => {
  it('maps height to getElevation and drops base', () => {
    const t = T({
      id: 'e',
      type: 'fill-extrusion',
      paint: {
        'fill-extrusion-color': '#aaa',
        'fill-extrusion-height': ['get', 'h'],
        'fill-extrusion-base': 10
      }
    });
    const props = materialize(t, 10);
    expect(props.extruded).toBe(true);
    expect((props.getElevation as (f: unknown) => number)(feature({ h: 42 }))).toBe(42);
    expect(t.diagnostics.find((d) => d.construct === 'fill-extrusion-base')?.kind).toBe('approximated');
  });
});

describe('symbol', () => {
  it('maps a text layer and reports the font substitution', () => {
    const t = T({
      id: 's',
      type: 'symbol',
      layout: { 'text-field': ['get', 'name'], 'text-size': 14, 'text-font': ['Noto Sans Bold'] },
      paint: { 'text-color': '#222' }
    });
    expect(t.kind).toBe('text');
    const props = materialize(t, 10);
    expect(props.getSize).toBe(14);
    expect((props.getText as (f: unknown) => string)(feature({ name: 'Oslo' }))).toBe('Oslo');
    expect(t.diagnostics.some((d) => d.construct === 'text-font')).toBe(true);
  });

  it('expands a {token} text-field', () => {
    const t = T({ id: 's', type: 'symbol', layout: { 'text-field': '{name} ({code})' } });
    const getText = materialize(t, 10).getText as (f: unknown) => string;
    expect(getText(feature({ name: 'Oslo', code: 'NO' }))).toBe('Oslo (NO)');
  });

  it('applies text-transform', () => {
    const t = T({
      id: 's',
      type: 'symbol',
      layout: { 'text-field': ['get', 'n'], 'text-transform': 'uppercase' }
    });
    const getText = materialize(t, 10).getText as (f: unknown) => string;
    expect(getText(feature({ n: 'oslo' }))).toBe('OSLO');
  });

  it('maps text-anchor to deck anchor and baseline', () => {
    const t = T({ id: 's', type: 'symbol', layout: { 'text-field': 'x', 'text-anchor': 'top-left' } });
    const props = materialize(t, 10);
    expect(props.getTextAnchor).toBe('start');
    expect(props.getAlignmentBaseline).toBe('top');
  });

  it('converts text-offset from ems to pixels', () => {
    const t = T({
      id: 's',
      type: 'symbol',
      layout: { 'text-field': 'x', 'text-size': 20, 'text-offset': [0, 1.5] }
    });
    expect(materialize(t, 10).getPixelOffset).toEqual([0, 30]);
  });

  it('asks for CollisionFilterExtension unless overlap is allowed', () => {
    expect(T({ id: 's', type: 'symbol', layout: { 'text-field': 'x' } }).needs).toContain('collision');
    expect(
      T({ id: 's', type: 'symbol', layout: { 'text-field': 'x', 'text-allow-overlap': true } }).needs
    ).not.toContain('collision');
  });

  it('refuses an icon-only symbol layer', () => {
    const t = T({ id: 's', type: 'symbol', layout: { 'icon-image': 'pin' } });
    expect(t.kind).toBe('unsupported');
    expect(t.diagnostics.find((d) => d.construct === 'symbol')?.kind).toBe('skipped');
  });

  it('keeps the text half of a text+icon layer and says the icon is gone', () => {
    const t = T({
      id: 's',
      type: 'symbol',
      layout: { 'text-field': ['get', 'n'], 'icon-image': 'pin' }
    });
    expect(t.kind).toBe('text');
    expect(t.diagnostics.find((d) => d.construct === 'icon-image')?.kind).toBe('approximated');
  });
});

describe('heatmap', () => {
  it('samples heatmap-color into a colorRange', () => {
    const t = T({
      id: 'h',
      type: 'heatmap',
      paint: {
        'heatmap-radius': 20,
        'heatmap-color': [
          'interpolate',
          ['linear'],
          ['heatmap-density'],
          0,
          'rgba(0,0,255,0)',
          1,
          'rgb(255,0,0)'
        ]
      }
    });
    expect(t.kind).toBe('heatmap');
    const range = materialize(t, 10).colorRange as number[][];
    expect(range).toHaveLength(6);
    expect(range[0]).toEqual([0, 0, 255, 0]);
    expect(range[5]).toEqual([255, 0, 0, 255]);
  });
});

describe('unsupported style layer types', () => {
  it.each(['raster', 'hillshade', 'background'])('refuses a %s layer over data', (type) => {
    const t = T({ id: 'x', type });
    expect(t.kind).toBe('unsupported');
  });
});

describe('zoom windows', () => {
  it('treats minzoom as inclusive and maxzoom as exclusive', () => {
    const t = T({ id: 'x', type: 'circle', minzoom: 5, maxzoom: 10 });
    expect(activeAtZoom(t, 4.99)).toBe(false);
    expect(activeAtZoom(t, 5)).toBe(true);
    expect(activeAtZoom(t, 9.99)).toBe(true);
    expect(activeAtZoom(t, 10)).toBe(false);
  });

  it('honours layout.visibility: none', () => {
    const t = T({ id: 'x', type: 'circle', layout: { visibility: 'none' } });
    expect(t.visible).toBe(false);
  });

  it('honours the Layer Object visible flag', () => {
    expect(T({ id: 'x', type: 'circle' }, { visible: false }).visible).toBe(false);
  });
});

describe('filter', () => {
  it('compiles a filter this client evaluates itself', () => {
    const t = T({ id: 'x', type: 'circle', filter: ['>', ['get', 'n'], 5] });
    expect(t.filter).not.toBeNull();
    expect(t.filter!(feature({ n: 10 }), 0)).toBe(true);
    expect(t.filter!(feature({ n: 1 }), 0)).toBe(false);
  });

  it('accepts a legacy filter', () => {
    const t = T({ id: 'x', type: 'circle', filter: ['in', 'class', 'a', 'b'] });
    expect(t.filter!(feature({ class: 'b' }), 0)).toBe(true);
    expect(t.filter!(feature({ class: 'c' }), 0)).toBe(false);
  });
});

describe('maplibre:paint-overrides', () => {
  it('merges overrides over the style layer paint', () => {
    const t = T(
      { id: 'f', type: 'fill', paint: { 'fill-color': '#ff0000' } },
      { paintOverrides: { 'fill-color': '#00ff00' } }
    );
    expect(materialize(t, 10).getFillColor).toEqual([0, 255, 0, 255]);
  });

  it('lets an overridden *-opacity replace rather than compound Layer opacity', () => {
    const t = T(
      { id: 'f', type: 'fill', paint: { 'fill-color': '#ff0000' } },
      { opacity: 0.5, paintOverrides: { 'fill-opacity': 0.8 } }
    );
    expect(materialize(t, 10).getFillColor).toEqual([255, 0, 0, 204]);
  });
});

describe('default portrayal', () => {
  it('translates without diagnostics beyond opacity notes', () => {
    const translated = defaultPortrayal().map((sl) => T(sl));
    expect(translated.map((t) => t.mapLibreType)).toEqual(['fill', 'line', 'line', 'circle']);
    expect(translated.every((t) => t.kind === 'geojson')).toBe(true);
    const blocking = translated.flatMap((t) =>
      t.diagnostics.filter((d) => d.kind === 'skipped' || d.kind === 'failed')
    );
    expect(blocking).toEqual([]);
  });

  it('is the spec\u2019s normative document, layer for layer', () => {
    // examples/default-portrayal.style.json in cng-map-spec. Transcribed, not
    // chosen: "Clients rendering a feature source with no `style` MUST draw it
    // as that document describes, up to their own translation loss."
    expect(defaultPortrayal()).toEqual([
      {
        id: 'default-fill',
        type: 'fill',
        filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': '#4a6f8a', 'fill-opacity': 0.35 }
      },
      {
        id: 'default-fill-outline',
        type: 'line',
        filter: ['==', ['geometry-type'], 'Polygon'],
        layout: { 'line-join': 'round' },
        paint: { 'line-color': '#2c4557', 'line-width': 1 }
      },
      {
        id: 'default-line',
        type: 'line',
        filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#2c4557', 'line-width': 1.5 }
      },
      {
        id: 'default-circle',
        type: 'circle',
        filter: ['==', ['geometry-type'], 'Point'],
        paint: {
          'circle-color': '#4a6f8a',
          'circle-radius': 4,
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 1
        }
      }
    ]);
  });

  it('keys each layer on geometry type, so an outline-only default is not invented', () => {
    const polygonOnly = defaultPortrayal().filter((l) =>
      JSON.stringify(l.filter).includes('Polygon')
    );
    expect(polygonOnly.map((l) => l.id)).toEqual(['default-fill', 'default-fill-outline']);
  });

  it('carries a source-layer into the default portrayal for vector tiles', () => {
    expect(defaultPortrayal('shops').every((l) => l['source-layer'] === 'shops')).toBe(true);
  });
});

describe('the dropped-property table', () => {
  it('names a reason for every entry', () => {
    for (const [key, reason] of Object.entries(DROPPED_PROPERTIES)) {
      expect(reason.length, key).toBeGreaterThan(10);
    }
  });
});

describe('separating the cheap zoom from the expensive one', () => {
  const zoomRamp = (lo: number, hi: number) => [
    'interpolate',
    ['linear'],
    ['zoom'],
    4,
    lo,
    10,
    hi
  ];

  it('a zoom ramp that does not vary per feature stays a constant', () => {
    const t = T({ id: 'l', type: 'line', paint: { 'line-width': zoomRamp(0.3, 1.4) } });
    expect(t.zoomDependent).toBe(true);
    // This is the whole point: a constant costs a uniform, not an attribute.
    expect(t.attributeZoomDependent).toBe(false);
    expect(attributeTriggers(t, 7)).toBeUndefined();
    expect(materialize(t, 7).getLineWidth).toBeCloseTo(0.85);
  });

  it('a zoom ramp over a feature property is attribute-zoom-dependent', () => {
    const t = T({
      id: 'f',
      type: 'fill',
      paint: {
        'fill-color': '#ff0000',
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 4, 0, 10, ['get', 'o']]
      }
    });
    expect(t.attributeZoomDependent).toBe(true);
    expect(attributeTriggers(t, 7.25)).toEqual({ getFillColor: 7.25 });
  });

  it('a zoom-dependent filter is attribute-zoom-dependent too', () => {
    const t = T({ id: 'f', type: 'fill', filter: ['>', ['zoom'], 8] });
    expect(t.filterZoomDependent).toBe(true);
    expect(t.attributeZoomDependent).toBe(true);
  });

  it('a plain feature-dependent prop never gets an update trigger', () => {
    const t = T({ id: 'f', type: 'fill', paint: { 'fill-color': ['get', 'c'] } });
    expect(t.zoomDependent).toBe(false);
    expect(t.attributeZoomDependent).toBe(false);
    expect(attributeTriggers(t, 7)).toBeUndefined();
  });

  it('binds constants to the live zoom and accessors to the quantised zoom', () => {
    const t = T({
      id: 'c',
      type: 'circle',
      paint: {
        'circle-radius': zoomRamp(1, 7),
        'circle-color': ['interpolate', ['linear'], ['zoom'], 4, '#000000', 10, ['get', 'c']]
      }
    });
    const props = materialize(t, 7.1, 7.25);
    // Constant: follows the camera continuously.
    expect(props.getPointRadius).toBeCloseTo(4.1);
    // Accessor: evaluated at the quantised zoom, which is what the
    // updateTriggers entry is keyed on, so the two can never disagree.
    const at7_25 = (props.getFillColor as (f: unknown) => number[])(
      feature({ c: '#ffffff' })
    );
    expect(at7_25).toEqual(
      (materialize(t, 7.25, 7.25).getFillColor as (f: unknown) => number[])(
        feature({ c: '#ffffff' })
      )
    );
  });
});
