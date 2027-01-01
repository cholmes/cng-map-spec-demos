import { describe, expect, it } from 'vitest';
import {
  absolutize,
  defaultView,
  effectiveGroup,
  extentZoomRange,
  initialVisibility,
  interactionPlan,
  layerInteraction,
  loadMapDocument,
  majorVersion,
  mergePatch,
  patchLayers,
  projectionCode,
  resolveStyle,
  unionLayerBboxes,
  viewForBbox
} from '../src/document.js';
import { resolveSource } from '../src/sources/index.js';
import { findLabelBoundary, LABEL_BOUNDARY_ID } from '../src/basemap.js';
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

describe('extension declarations', () => {
  const uri = (name: string): string => `https://cholmes.github.io/cng-map-spec/extensions/${name}/schema.json`;

  it('reports an official extension this client does not implement as a map-level approximated note', async () => {
    const loaded = await loadMapDocument(doc({ extensions: [uri('provenance'), uri('filters')] }));
    const notes = loaded.diagnostics.filter((d) => d.construct === 'extensions');
    expect(notes).toHaveLength(2);
    for (const n of notes) {
      expect(n.scope).toBe('map');
      expect(n.kind).toBe('approximated');
    }
    expect(notes[0]!.message).toContain('"provenance"');
    expect(notes[1]!.message).toContain('"filters"');
  });

  it('stays silent on implemented official extensions and on vendor extensions', async () => {
    const loaded = await loadMapDocument(
      doc({
        extensions: [
          uri('styles'),
          uri('legends'),
          uri('popups'),
          uri('groups'),
          uri('projections'),
          uri('alternates'),
          uri('ogc-services'),
          uri('controls'),
          uri('maplibre'),
          'https://example.com/acme/schema.json'
        ]
      })
    );
    expect(loaded.diagnostics.filter((d) => d.construct === 'extensions')).toHaveLength(0);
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
    expect(d?.kind).toBe('skipped');
  });
});

describe('URL template carve-out', () => {
  it('restores braces a URL parser percent-encoded', () => {
    // "If it is relative, a client resolves it as a URL and then restores the
    // braces \u2014 percent-encoding them, as a URL parser will, breaks the
    // template."
    const d = absolutize(
      doc({ layers: [layer({ source: { type: 'xyz', href: 'tiles/{z}/{x}/{y}.png' } })] }),
      'https://e.org/maps/a.map.json'
    );
    expect(d.layers![0]!.source.href).toBe('https://e.org/maps/tiles/{z}/{x}/{y}.png');
  });

  it('restores {s} and a wmts template too', () => {
    const d = absolutize(
      doc({
        layers: [
          layer({
            id: 'a',
            source: { type: 'xyz', href: '{s}/t/{z}/{x}/{y}.png', servers: ['a', 'b'] } as Source
          }),
          layer({
            id: 'b',
            source: {
              type: 'wmts',
              href: 'caps.xml',
              layer: 'L',
              template: 'wmts/{TileMatrix}/{TileRow}/{TileCol}.png'
            } as Source
          })
        ]
      }),
      'https://e.org/maps/a.map.json'
    );
    expect(d.layers![0]!.source.href).toBe('https://e.org/maps/{s}/t/{z}/{x}/{y}.png');
    expect((d.layers![1]!.source as { template: string }).template).toBe(
      'https://e.org/maps/wmts/{TileMatrix}/{TileRow}/{TileCol}.png'
    );
  });

  it('leaves an absolute template untouched', () => {
    const href = 'https://tiles.e.org/{z}/{x}/{y}.png';
    const d = absolutize(
      doc({ layers: [layer({ source: { type: 'xyz', href } })] }),
      'https://e.org/a.map.json'
    );
    expect(d.layers![0]!.source.href).toBe(href);
  });
});

describe('style patch rule', () => {
  const referenced = [
    { id: 'a', type: 'fill', paint: { 'fill-color': '#f00' } },
    { id: 'b', type: 'line' }
  ];

  it('merges property by property, keeping what the publisher wrote', () => {
    // "An inline layer therefore merges into the referenced layer of the same
    // id property by property \u2014 {"id": "roads", "paint": {"line-color":
    // "#f00"}} changes the colour and keeps every other paint and layout
    // property the publisher wrote."
    const sheet = [
      {
        id: 'roads',
        type: 'line',
        minzoom: 5,
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': '#999', 'line-width': 2 }
      }
    ];
    const out = patchLayers(sheet, [{ id: 'roads', type: 'line', paint: { 'line-color': '#f00' } }]);
    expect(out).toEqual([
      {
        id: 'roads',
        type: 'line',
        minzoom: 5,
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': '#f00', 'line-width': 2 }
      }
    ]);
  });

  it('deletes a member an override sets to null, per RFC 7396', () => {
    const out = patchLayers(
      [{ id: 'a', type: 'fill', minzoom: 4, paint: { 'fill-color': '#f00', 'fill-opacity': 0.5 } }],
      [{ id: 'a', type: 'fill', minzoom: null, paint: { 'fill-opacity': null } } as never]
    );
    expect(out[0]).toEqual({ id: 'a', type: 'fill', paint: { 'fill-color': '#f00' } });
  });

  it('replaces arrays and scalars rather than merging them', () => {
    const out = patchLayers(
      [{ id: 'a', type: 'line', filter: ['==', 'a', 1], paint: { 'line-dasharray': [1, 2, 3] } }],
      [{ id: 'a', type: 'line', filter: ['==', 'b', 2], paint: { 'line-dasharray': [4, 5] } }]
    );
    expect(out[0]!.filter).toEqual(['==', 'b', 2]);
    expect(out[0]!.paint!['line-dasharray']).toEqual([4, 5]);
  });

  it('ignores an override naming an id the referenced style does not contain', () => {
    // 0.1.0 said replace-and-append; it is now ignore. "An override is a
    // statement about something that exists, and a publisher who has since
    // removed a layer has made a change the override has no standing to undo."
    const out = patchLayers(referenced, [{ id: 'c', type: 'circle' }]);
    expect(out.map((l) => l.id)).toEqual(['a', 'b']);
  });

  it('ignores an unmatched override even when the reference resolved to nothing', async () => {
    const resolved = await resolveStyle({ href: 'https://e.org/s.json', layers: [{ id: 'c', type: 'circle' }] }, 'L', async () =>
      json({ version: 8, layers: [] })
    );
    expect(resolved!.layers).toEqual([]);
  });

  it('names the overrides it ignored', async () => {
    const resolved = await resolveStyle(
      { href: 'https://e.org/s.json', layers: [{ id: 'c', type: 'circle' }] },
      'L',
      async () => json({ version: 8, layers: [{ id: 'a', type: 'fill' }] })
    );
    const note = resolved!.diagnostics.find((d) => d.construct === 'style.layers');
    expect(note?.message).toContain('c');
  });

  it('keeps every inline layer when there is no href: that form is the whole style', () => {
    expect(patchLayers([], [{ id: 'c', type: 'circle' }]).map((l) => l.id)).toEqual(['c']);
    expect(
      patchLayers([], [{ id: 'c', type: 'circle' }], false).map((l) => l.id)
    ).toEqual(['c']);
  });

  it('merges nested objects recursively', () => {
    expect(
      mergePatch({ a: { b: 1, c: 2 }, d: 3 }, { a: { c: 9, e: 4 } })
    ).toEqual({ a: { b: 1, c: 9, e: 4 }, d: 3 });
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
    expect(resolved!.diagnostics.find((d) => d.construct === 'sprite')?.kind).toBe('approximated');
  });
});

describe('default view', () => {
  it('prefers an explicit view', () => {
    expect(defaultView(doc({ view: { center: [1, 2], zoom: 7 } })).zoom).toBe(7);
  });

  it('fits a view given as a bbox', () => {
    const v = defaultView(doc({ view: { bbox: [0, 0, 10, 10] } }));
    expect(v.center).toEqual([5, 5]);
    expect(v.zoom).toBeGreaterThan(1);
  });

  it('lets view.bbox win over center and zoom when both are present', () => {
    // "`bbox` wins when both are present: a document carrying both is one an
    // editor re-saved, and the box is the authored intent."
    const v = defaultView(doc({ view: { bbox: [0, 0, 10, 10], center: [-100, 40], zoom: 12 } }));
    expect(v.center).toEqual([5, 5]);
    expect(v.zoom).not.toBe(12);
  });

  it('applies bearing and pitch to either form', () => {
    expect(defaultView(doc({ view: { bbox: [0, 0, 10, 10], bearing: 30, pitch: 45 } }))).toMatchObject(
      { bearing: 30, pitch: 45 }
    );
    expect(
      defaultView(doc({ view: { center: [1, 2], zoom: 7, bearing: 30, pitch: 45 } }))
    ).toMatchObject({ bearing: 30, pitch: 45 });
  });

  it('does not let extent.bbox stand in for a bbox-only view', () => {
    // The bug this closes: a bbox-only view opened the world at [0,0] z1 while
    // extent.bbox went on clamping the pan.
    const v = defaultView(doc({ view: { bbox: [4, 4, 6, 6] }, extent: { bbox: [0, 0, 10, 10] } }));
    expect(v.center).toEqual([5, 5]);
    expect(v.zoom).toBeGreaterThan(defaultView(doc({ extent: { bbox: [0, 0, 10, 10] } })).zoom);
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

  it('prefers a declared cng:label-boundary to the text-field heuristic', () => {
    // "Clients that interleave insert overlay layers immediately before this
    // layer when present, and MUST prefer it to the `text-field` heuristic."
    const layers = [
      { id: 'bg', type: 'background' },
      { id: LABEL_BOUNDARY_ID, type: 'symbol', layout: { visibility: 'none' } },
      { id: 'labels', type: 'symbol', layout: { 'text-field': '{name}' } }
    ];
    expect(findLabelBoundary(layers)).toEqual({ index: 1, id: LABEL_BOUNDARY_ID });
  });

  it('finds the declared boundary by id wherever it sits, never by index', () => {
    const layers = [
      { id: 'labels', type: 'symbol', layout: { 'text-field': '{name}' } },
      { id: 'more-labels', type: 'symbol', layout: { 'text-field': '{ref}' } },
      { id: LABEL_BOUNDARY_ID, type: 'symbol', layout: { visibility: 'none' } }
    ];
    expect(findLabelBoundary(layers)).toEqual({ index: 2, id: LABEL_BOUNDARY_ID });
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

  it('prefers a fast-host tilejson alternate over a readable canonical pmtiles', () => {
    const d = diags();
    const src: Source = {
      type: 'pmtiles',
      href: 'https://example.com/a.pmtiles',
      data_type: 'vector',
      alternates: [
        { type: 'tilejson', href: 'https://tiles.portolan-sdi.org/a.json', data_type: 'vector' }
      ]
    };
    const chosen = chooseDelivery(src, 'L', d)!;
    expect(chosen.index).toBe(0);
    expect(chosen.source.type).toBe('tilejson');
    const note = d.find((x) => x.construct === 'alternates')!;
    expect(note.kind).toBe('loaded');
    expect(note.message).toContain('fast tile host');
    expect(d.some((x) => x.kind === 'approximated')).toBe(false);
  });

  it('does not prefer a non-fast-host tilejson alternate over a canonical pmtiles', () => {
    const d = diags();
    const src: Source = {
      type: 'pmtiles',
      href: 'https://example.com/a.pmtiles',
      data_type: 'vector',
      alternates: [
        { type: 'tilejson', href: 'https://tiles.example.com/a.json', data_type: 'vector' }
      ]
    };
    expect(chooseDelivery(src, 'L', d)!.index).toBe(-1);
  });

  it('honours a custom fast tile host list', () => {
    const d = diags();
    const src: Source = {
      type: 'pmtiles',
      href: 'https://example.com/a.pmtiles',
      data_type: 'vector',
      alternates: [
        { type: 'xyz', href: 'https://tiles.example.com/{z}/{x}/{y}.mvt', format: 'mvt' } as Source
      ]
    };
    expect(chooseDelivery(src, 'L', d, { fastTileHosts: ['example.com'] })!.index).toBe(0);
  });

  it('is unchanged when no delivery is on a fast tile host', () => {
    const d = diags();
    const src: Source = {
      type: 'geoparquet',
      href: 'https://example.com/a.parquet',
      alternates: [
        { type: 'pmtiles', href: 'https://example.com/a.pmtiles', data_type: 'vector' }
      ]
    };
    const chosen = chooseDelivery(src, 'L', d)!;
    expect(chosen.index).toBe(0);
    expect(d.some((x) => x.kind === 'approximated' && x.message.includes('serves it better'))).toBe(
      true
    );
  });

  it('scores a wmts delivery by whether it carries a template', () => {
    expect(supportability({ type: 'wmts', href: 'a', layer: 'x' } as Source)).toBe(0);
    expect(
      supportability({
        type: 'wmts',
        href: 'a',
        layer: 'x',
        template: 'https://e.org/{TileMatrix}/{TileRow}/{TileCol}.png'
      } as Source)
    ).toBe(3);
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

/* ------------------------------------------------------------------ *
 * Unreleased spec: zoom_range, popup/tooltip aliases, interaction,
 * projection object, local sources, alternates purpose
 * ------------------------------------------------------------------ */

describe('extentZoomRange', () => {
  it('reads zoom_range, both ends inclusive', () => {
    expect(extentZoomRange({ zoom_range: [4, 18] })).toEqual({ min: 4, max: 18 });
  });

  it('reads the legacy minzoom/maxzoom spelling as an alias', () => {
    expect(extentZoomRange({ minzoom: 3, maxzoom: 12 })).toEqual({ min: 3, max: 12 });
    expect(extentZoomRange({ minzoom: 3 })).toEqual({ min: 3, max: undefined });
    expect(extentZoomRange({ maxzoom: 12 })).toEqual({ min: undefined, max: 12 });
  });

  it('zoom_range wins over the legacy spelling when both appear', () => {
    expect(extentZoomRange({ zoom_range: [2, 10], minzoom: 5, maxzoom: 20 })).toEqual({
      min: 2,
      max: 10
    });
  });

  it('is empty for no extent or no zoom fields', () => {
    expect(extentZoomRange(undefined)).toEqual({});
    expect(extentZoomRange({ bbox: [0, 0, 1, 1] })).toEqual({ min: undefined, max: undefined });
  });
});

describe('layerInteraction', () => {
  const src: Source = { type: 'geojson', href: 'https://example.com/a.json' };

  it('passes popup, tooltip and highlight through', () => {
    const li = layerInteraction({
      id: 'l',
      source: src,
      popup: { attributes: ['a'] },
      tooltip: { attributes: ['b'] },
      highlight: true
    });
    expect(li.popup).toEqual({ attributes: ['a'] });
    expect(li.tooltip).toEqual({ attributes: ['b'] });
    expect(li.highlight).toBe(true);
  });

  it('reads the removed trigger:"hover" as a tooltip, not a popup', () => {
    const li = layerInteraction({
      id: 'l',
      source: src,
      popup: { attributes: ['name'], trigger: 'hover' }
    });
    expect(li.popup).toBeUndefined();
    expect(li.tooltip).toMatchObject({ attributes: ['name'] });
  });

  it('an explicit tooltip wins over the legacy alias', () => {
    const li = layerInteraction({
      id: 'l',
      source: src,
      popup: { attributes: ['x'], trigger: 'hover' },
      tooltip: { attributes: ['y'] }
    });
    expect(li.tooltip).toEqual({ attributes: ['y'] });
    expect(li.popup).toBeUndefined();
  });

  it('trigger:"click" stays a click popup; highlight defaults false', () => {
    const li = layerInteraction({
      id: 'l',
      source: src,
      popup: { attributes: ['a'], trigger: 'click' }
    });
    expect(li.popup).toMatchObject({ attributes: ['a'] });
    expect(li.tooltip).toBeUndefined();
    expect(li.highlight).toBe(false);
  });
});

describe('projectionCode', () => {
  it('defaults to EPSG:3857 and accepts both forms', () => {
    expect(projectionCode(undefined)).toBe('EPSG:3857');
    expect(projectionCode('EPSG:28992')).toBe('EPSG:28992');
    expect(projectionCode({ code: 'EPSG:28992', def: '+proj=sterea …' })).toBe('EPSG:28992');
  });

  it('reads 102100 as EPSG:3857 (the spec MUST)', () => {
    expect(projectionCode('102100')).toBe('EPSG:3857');
    expect(projectionCode('ESRI:102100')).toBe('EPSG:3857');
    expect(projectionCode({ code: 'EPSG:102100' })).toBe('EPSG:3857');
  });
});

describe('interactionPlan', () => {
  it('everything defaults to enabled', () => {
    const p = interactionPlan(undefined);
    expect(p).toMatchObject({
      scrollZoom: true,
      dragPan: true,
      dragRotate: true,
      keyboard: true,
      touchZoomRotate: true,
      touchRotation: true
    });
    expect(p.diagnostics).toEqual([]);
  });

  it('maps each boolean onto its MapLibre handler', () => {
    const p = interactionPlan({
      scroll_zoom: false,
      drag_pan: false,
      drag_rotate: false,
      keyboard: false,
      touch_zoom: false,
      touch_rotate: false
    });
    expect(p).toMatchObject({
      scrollZoom: false,
      dragPan: false,
      dragRotate: false,
      keyboard: false,
      touchZoomRotate: false,
      touchRotation: false
    });
    expect(p.diagnostics).toEqual([]);
  });

  it('touch_rotate alone switches rotation inside the pinch handler', () => {
    const p = interactionPlan({ touch_rotate: false });
    expect(p.touchZoomRotate).toBe(true);
    expect(p.touchRotation).toBe(false);
    expect(p.diagnostics).toEqual([]);
  });

  it('touch_zoom:false with touch_rotate:true cannot be honoured and says so', () => {
    const p = interactionPlan({ touch_zoom: false, touch_rotate: true });
    expect(p.touchZoomRotate).toBe(false);
    expect(p.touchRotation).toBe(false);
    expect(p.diagnostics).toMatchObject([
      { kind: 'approximated', construct: 'interaction.touch_rotate' }
    ]);
  });
});

describe('local sources and alternates purpose', () => {
  it('a local source is skipped with the file name in the diagnostic', async () => {
    const diagnostics: Diagnostic[] = [];
    const resolved = await resolveSource(
      layer({ source: { type: 'local', name: 'rivers.shp' } as Source }),
      diagnostics
    );
    expect(resolved.kind).toBe('unsupported');
    expect(diagnostics).toMatchObject([{ kind: 'skipped', construct: 'local', scope: 'l' }]);
    expect(diagnostics[0]!.message).toContain('rivers.shp');
  });

  it('a local source still falls through to a supported alternate', () => {
    const diagnostics: Diagnostic[] = [];
    const chosen = chooseDelivery(
      {
        type: 'local',
        name: 'rivers.shp',
        alternates: [{ type: 'pmtiles', href: 'https://example.com/r.pmtiles' }]
      } as Source,
      'l',
      diagnostics
    );
    expect(chosen!.source.type).toBe('pmtiles');
  });

  it('never upgrades to a lower-fidelity or rendered alternate over a readable primary', () => {
    const diagnostics: Diagnostic[] = [];
    // geoparquet scores 2; the tiled alternate scores 3 and would normally win.
    const chosen = chooseDelivery(
      {
        type: 'geoparquet',
        href: 'https://example.com/a.parquet',
        alternates: [
          { type: 'pmtiles', href: 'https://example.com/a.pmtiles', purpose: 'lower-fidelity' }
        ]
      } as Source,
      'l',
      diagnostics
    );
    expect(chosen!.source.type).toBe('geoparquet');
    // Without the purpose marker the tiled delivery is preferred, as before.
    const unmarked = chooseDelivery(
      {
        type: 'geoparquet',
        href: 'https://example.com/a.parquet',
        alternates: [{ type: 'pmtiles', href: 'https://example.com/a.pmtiles' }]
      } as Source,
      'l',
      []
    );
    expect(unmarked!.source.type).toBe('pmtiles');
  });
});

describe('new optional fields parse inert', () => {
  it('a document using every new field still loads', async () => {
    const d = doc({
      style_spec: { dialect: 'maplibre', min_version: '8' },
      interaction: { scroll_zoom: false },
      projection: { code: 'EPSG:3857' },
      groups: [
        { id: 'parent-group' },
        { id: 'child', parent: 'parent-group' }
      ],
      legend: {
        entries: [
          {
            label: 'CA/OR',
            values: ['CA', 'OR'],
            symbol: { type: 'fill', color: '#aabbcc' }
          }
        ],
        field: 'state'
      },
      layers: [
        layer({
          source: {
            type: 'pmtiles',
            href: 'https://example.com/a.pmtiles',
            crs: 'EPSG:3857',
            auth: { scheme: 'query-param', name: 'api_key' },
            alternates: [
              { type: 'xyz', href: 'https://example.com/{z}/{x}/{y}.png', purpose: 'rendered' }
            ]
          } as Source
        })
      ]
    });
    const loaded = await loadMapDocument(d);
    expect(loaded.doc.layers).toHaveLength(1);
    expect(loaded.diagnostics).toEqual([]);
  });
});
