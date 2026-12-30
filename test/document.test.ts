import { describe, expect, it } from 'vitest';
import {
  absolutize,
  defaultView,
  effectiveGroup,
  initialVisibility,
  loadMapDocument,
  majorVersion,
  patchLayers,
  resolveStyle,
  unionLayerBboxes,
  viewForBbox
} from '../src/document.js';
import { findLabelBoundary } from '../src/basemap.js';
import { chooseDelivery, supportability } from '../src/sources/alternates.js';
import { bindSourceLayer, firstPosition, layerActiveAtZoom } from '../src/layers.js';
import { selectFeatures } from '../src/sources/features.js';
import { legendFromStyle, renderLegendSymbol } from '../src/legend.js';
import { translateStyleLayer } from '../src/style/translate.js';
import type { Diagnostic, MapDocument, MapLayer, Source } from '../src/types.js';

const doc = (over: Partial<MapDocument> = {}): MapDocument => ({
  map_version: '0.1.0',
  type: 'Map',
  title: 'T',
  ...over
});

const layer = (over: Partial<MapLayer> = {}): MapLayer => ({
  id: 'l',
  source: { type: 'geojson', href: 'a.json' },
  ...over
});

const json = (body: unknown): Response =>
  ({ ok: true, status: 200, statusText: 'OK', json: async () => body }) as Response;

describe('version tolerance', () => {
  it('treats the 0.x minor as the major version', () => {
    expect(majorVersion('0.1.0')).toBe('0.1');
    expect(majorVersion('0.2.3')).toBe('0.2');
    expect(majorVersion('1.4.0')).toBe('1');
  });

  it('reads a newer minor version with a note rather than failing', async () => {
    const loaded = await loadMapDocument(doc({ map_version: '0.2.0' }));
    expect(loaded.doc.title).toBe('T');
    expect(loaded.diagnostics.some((d) => d.construct === 'map_version')).toBe(true);
  });
});

describe('relative references', () => {
  it('resolves hrefs against the self link', () => {
    const d = absolutize(
      doc({
        links: [{ href: 'https://e.org/maps/a.map.json', rel: 'self' }],
        layers: [layer({ source: { type: 'geojson', href: '../data/a.geojson' } })]
      }),
      'https://e.org/maps/a.map.json'
    );
    expect(d.layers![0]!.source.href).toBe('https://e.org/data/a.geojson');
  });

  it('resolves a relative thumbnail, which is not under an href key', () => {
    const d = absolutize(doc({ thumbnail: 'thumbs/a.png' }), 'https://e.org/maps/a.map.json');
    expect(d.thumbnail).toBe('https://e.org/maps/thumbs/a.png');
  });

  it('leaves a data: URI thumbnail alone', () => {
    const uri = 'data:image/png;base64,iVBORw0KGgo=';
    expect(absolutize(doc({ thumbnail: uri }), 'https://e.org/a.json').thumbnail).toBe(uri);
  });

  it('warns when a relative reference has no base at all', async () => {
    const loaded = await loadMapDocument(doc({ layers: [layer()] }));
    const d = loaded.diagnostics.find((x) => x.construct === 'relative references');
    expect(d?.kind).toBe('unsupported');
  });
});

describe('style patch rule', () => {
  const referenced = [
    { id: 'a', type: 'fill', paint: { 'fill-color': '#f00' } },
    { id: 'b', type: 'line' }
  ];

  it('replaces a referenced layer in place when ids match', () => {
    const out = patchLayers(referenced, [{ id: 'a', type: 'fill', paint: { 'fill-color': '#00f' } }]);
    expect(out.map((l) => l.id)).toEqual(['a', 'b']);
    expect(out[0]!.paint!['fill-color']).toBe('#00f');
  });

  it('appends inline layers that match nothing', () => {
    const out = patchLayers(referenced, [{ id: 'c', type: 'circle' }]);
    expect(out.map((l) => l.id)).toEqual(['a', 'b', 'c']);
  });

  it('uses inline layers alone when there is no referenced sheet', () => {
    expect(patchLayers([], [{ id: 'c', type: 'circle' }]).map((l) => l.id)).toEqual(['c']);
  });

  it('applies the four-key rule and reports what it ignored', async () => {
    const resolved = await resolveStyle({ href: 'https://e.org/s.json' }, 'L', async () =>
      json({
        version: 8,
        sources: { foo: {} },
        center: [0, 0],
        terrain: {},
        layers: [{ id: 'a', type: 'fill' }]
      })
    );
    expect(resolved!.layers.map((l) => l.id)).toEqual(['a']);
    const note = resolved!.diagnostics.find((d) => d.construct === 'style document keys');
    expect(note?.message).toContain('sources');
    expect(note?.message).toContain('terrain');
  });

  it('reports that a declared sprite will not be loaded', async () => {
    const resolved = await resolveStyle({ href: 'https://e.org/s.json' }, 'L', async () =>
      json({ version: 8, sprite: 'https://e.org/sprite', layers: [{ id: 'a', type: 'fill' }] })
    );
    expect(resolved!.diagnostics.find((d) => d.construct === 'sprite')?.kind).toBe('dropped');
  });
});

describe('default view', () => {
  it('prefers an explicit view', () => {
    expect(defaultView(doc({ view: { center: [1, 2], zoom: 7 } })).zoom).toBe(7);
  });

  it('falls back to extent.bbox', () => {
    const v = defaultView(doc({ extent: { bbox: [0, 0, 10, 10] } }));
    expect(v.center).toEqual([5, 5]);
  });

  it('falls back to the union of layer bboxes', () => {
    const v = defaultView(
      doc({
        layers: [
          layer({ id: 'a', bbox: [0, 0, 2, 2] }),
          layer({ id: 'b', bbox: [8, 8, 10, 10] })
        ]
      })
    );
    expect(v.center).toEqual([5, 5]);
  });

  it('falls back to the world', () => {
    expect(defaultView(doc()).center).toEqual([0, 0]);
  });

  it('unions 6-element bboxes on their horizontal members', () => {
    expect(unionLayerBboxes([layer({ bbox: [0, 1, 100, 4, 5, 200] })])).toEqual([0, 1, 4, 5]);
  });

  it('zooms further in for a smaller bbox', () => {
    expect(viewForBbox([0, 0, 1, 1]).zoom).toBeGreaterThan(viewForBbox([0, 0, 50, 50]).zoom);
  });
});

describe('groups', () => {
  const grouped = doc({
    groups: [{ id: 'g', visibility_mode: 'exclusive' }],
    layers: [
      layer({ id: 'a', group: 'g' }),
      layer({ id: 'b', group: 'g' }),
      layer({ id: 'c', group: 'g', visible: false })
    ]
  });

  it('keeps only the last visible member of an exclusive group', () => {
    const vis = initialVisibility(grouped);
    expect(vis.get('a')).toBe(false);
    expect(vis.get('b')).toBe(true);
    expect(vis.get('c')).toBe(false);
  });

  it('leaves an independent group alone', () => {
    const vis = initialVisibility(
      doc({
        groups: [{ id: 'g' }],
        layers: [layer({ id: 'a', group: 'g' }), layer({ id: 'b', group: 'g' })]
      })
    );
    expect(vis.get('a')).toBe(true);
    expect(vis.get('b')).toBe(true);
  });

  it('ignores a group id that matches no Group Object', () => {
    expect(effectiveGroup(layer({ group: 'nope' }), doc())).toBeUndefined();
    expect(effectiveGroup(layer({ group: 'g' }), doc({ groups: [{ id: 'g' }] }))).toBe('g');
  });
});

describe('label boundary', () => {
  it('prefers the first symbol layer that has a text-field', () => {
    const layers = [
      { id: 'bg', type: 'background' },
      { id: 'arrows', type: 'symbol', layout: { 'icon-image': 'arrow' } },
      { id: 'labels', type: 'symbol', layout: { 'text-field': '{name}' } }
    ];
    expect(findLabelBoundary(layers)).toEqual({ index: 2, id: 'labels' });
  });

  it('falls back to the first symbol layer', () => {
    const layers = [
      { id: 'bg', type: 'background' },
      { id: 'arrows', type: 'symbol', layout: { 'icon-image': 'arrow' } }
    ];
    expect(findLabelBoundary(layers)).toEqual({ index: 1, id: 'arrows' });
  });

  it('falls back to the end when there is no symbol layer at all', () => {
    expect(findLabelBoundary([{ id: 'bg', type: 'background' }])).toEqual({ index: 1, id: undefined });
  });
});

describe('alternates', () => {
  const diags = (): Diagnostic[] => [];

  it('uses the canonical source when there are no alternates', () => {
    const src: Source = { type: 'geoparquet', href: 'a.parquet' };
    expect(chooseDelivery(src, 'L', diags())!.index).toBe(-1);
  });

  it('returns null when nothing is supported', () => {
    const d = diags();
    expect(chooseDelivery({ type: 'wmts', href: 'a', layer: 'x' } as Source, 'L', d)).toBeNull();
  });

  it('prefers a tiled alternate over a whole-file canonical source', () => {
    const d = diags();
    const src: Source = {
      type: 'geoparquet',
      href: 'a.parquet',
      alternates: [{ type: 'pmtiles', href: 'a.pmtiles', data_type: 'vector' }]
    };
    const chosen = chooseDelivery(src, 'L', d)!;
    expect(chosen.index).toBe(0);
    expect(chosen.source.type).toBe('pmtiles');
    expect(d.some((x) => x.message.includes('serves it better'))).toBe(true);
  });

  it('keeps the canonical source when it is already the best', () => {
    const d = diags();
    const src: Source = {
      type: 'pmtiles',
      href: 'a.pmtiles',
      alternates: [{ type: 'geoparquet', href: 'a.parquet' }]
    };
    expect(chooseDelivery(src, 'L', d)!.index).toBe(-1);
  });

  it('skips an unsupported alternate and says so', () => {
    const d = diags();
    const src: Source = {
      type: 'geojson',
      href: 'a.json',
      alternates: [{ type: 'wmts', href: 'w', layer: 'x' } as Source]
    };
    expect(chooseDelivery(src, 'L', d)!.source.type).toBe('geojson');
    expect(d.some((x) => x.message.includes('skipped unsupported'))).toBe(true);
  });

  it('reports a nested alternates list as forbidden', () => {
    const d = diags();
    chooseDelivery(
      {
        type: 'geojson',
        href: 'a.json',
        alternates: [{ type: 'pmtiles', href: 'p', alternates: [{ type: 'geojson', href: 'z' }] }]
      } as Source,
      'L',
      d
    );
    expect(d.some((x) => x.message.includes('forbids'))).toBe(true);
  });

  it('scores a wmts delivery as unsupported', () => {
    expect(supportability({ type: 'wmts', href: 'a', layer: 'x' } as Source)).toBe(0);
    expect(supportability({ type: 'pmtiles', href: 'a' })).toBeGreaterThan(
      supportability({ type: 'geoparquet', href: 'a' })
    );
  });

  it('refuses an ogc-tiles alternate in a non-WebMercator matrix set', () => {
    expect(
      supportability({ type: 'ogc-tiles', href: 'a', tile_matrix_set: 'WorldCRS84Quad' } as Source)
    ).toBe(0);
  });
});

describe('source-layer binding', () => {
  const t = (sourceLayer?: string) =>
    translateStyleLayer(
      { id: 's', type: 'circle', ...(sourceLayer ? { 'source-layer': sourceLayer } : {}) },
      { layerId: 'L' }
    );

  it('applies no filter when the style layer names no source-layer', () => {
    expect(bindSourceLayer(t(), ['shops'])).toBeUndefined();
  });

  it('filters when the named source-layer is present', () => {
    expect(bindSourceLayer(t('shops'), ['shops'])).toBe('shops');
  });

  it('drops the style layer when the source-layer is absent from the data', () => {
    expect(bindSourceLayer(t('shops'), ['roads'])).toBeNull();
  });

  it('trusts the name when the archive lists no layers', () => {
    expect(bindSourceLayer(t('shops'), undefined)).toBe('shops');
  });
});

describe('feature selection', () => {
  const features = [
    { type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [0, 0] }, properties: { n: 1 } },
    { type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [1, 1] }, properties: { n: 9 } },
    {
      type: 'Feature' as const,
      geometry: { type: 'Polygon' as const, coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
      properties: { n: 5 }
    }
  ];

  it('keeps only the geometry types the style layer draws', () => {
    expect(selectFeatures(features, ['Point', 'MultiPoint'], null, 0)).toHaveLength(2);
    expect(selectFeatures(features, ['Polygon', 'MultiPolygon'], null, 0)).toHaveLength(1);
  });

  it('applies the compiled filter', () => {
    const kept = selectFeatures(features, ['Point', 'MultiPoint'], (f) => Number(f.properties?.n) > 5, 0);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.properties!.n).toBe(9);
  });
});

describe('Layer Object zoom window', () => {
  it('is inclusive at minzoom and exclusive at maxzoom', () => {
    const l = layer({ minzoom: 11, maxzoom: 16 });
    expect(layerActiveAtZoom(l, 10.9)).toBe(false);
    expect(layerActiveAtZoom(l, 11)).toBe(true);
    expect(layerActiveAtZoom(l, 15.9)).toBe(true);
    expect(layerActiveAtZoom(l, 16)).toBe(false);
  });
});

describe('positions for text and heatmap layers', () => {
  it('takes the first coordinate of any geometry', () => {
    expect(firstPosition({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [1, 2] } })).toEqual([1, 2]);
    expect(
      firstPosition({
        type: 'Feature',
        properties: {},
        geometry: { type: 'Polygon', coordinates: [[[3, 4], [5, 6]]] }
      })
    ).toEqual([3, 4]);
  });
});

describe('legends', () => {
  it('renders each symbol type', () => {
    expect(renderLegendSymbol({ type: 'fill', color: '#f00', outline: '#000' })).toContain('<rect');
    expect(renderLegendSymbol({ type: 'line', color: '#f00', dash: [2, 1], width: 3 })).toContain(
      'stroke-dasharray="6 3"'
    );
    expect(renderLegendSymbol({ type: 'circle', color: '#f00', radius: 5 })).toContain('<circle');
    expect(
      renderLegendSymbol({ type: 'gradient', stops: [{ color: '#fff' }, { color: '#000' }] })
    ).toContain('linearGradient');
    expect(renderLegendSymbol({ type: 'image', href: 'a.png' })).toContain('<img');
  });

  it('honours the new opacity and outline_width fields', () => {
    const svg = renderLegendSymbol({
      type: 'fill',
      color: '#f00',
      opacity: 0.5,
      outline: '#000',
      outline_width: 3
    });
    expect(svg).toContain('fill-opacity="0.5"');
    expect(svg).toContain('stroke-width="3"');
  });

  it('derives entries only for constant paint', () => {
    const constant = translateStyleLayer(
      { id: 's', type: 'circle', paint: { 'circle-color': '#D9664E', 'circle-radius': 6 } },
      { layerId: 'L' }
    );
    const derived = legendFromStyle(layer({ title: 'Shops' }), [constant]);
    expect(derived!.entries[0]!.symbol).toMatchObject({ type: 'circle', radius: 6 });

    const dataDriven = translateStyleLayer(
      { id: 's', type: 'circle', paint: { 'circle-color': ['get', 'colour'] } },
      { layerId: 'L' }
    );
    expect(legendFromStyle(layer(), [dataDriven])).toBeNull();
  });
});
