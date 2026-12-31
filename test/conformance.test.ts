/**
 * Conformance checks for the parts of the spec that are a sentence about what
 * a client MUST do rather than a translation: the `wmts` `template`, the
 * default portrayal of a tiled source, the COG required-core parameters, the
 * status vocabulary, and the non-canonical delivery report.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { openWmts, fillWmtsTemplate, openOgcTiles } from '../src/sources/tiles.js';
import { resampleMethodFor } from '../src/sources/cog.js';
import { reportMissingDataType, resolveSource } from '../src/sources/index.js';
import { buildBasemapStyle, placementDiagnostics } from '../src/basemap.js';
import { defaultPortrayalFor } from '../src/style/defaults.js';
import { chooseDelivery } from '../src/sources/alternates.js';
import { exclusiveGroupLosers } from '../src/document.js';
import { bindSourceLayer, prepareStyleLayers, unboundStyleLayers } from '../src/layers.js';
import type { Diagnostic, MapDocument, MapLayer, Source } from '../src/types.js';

const sample = (name: string): MapDocument =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../demo/maps/${name}`, import.meta.url)), 'utf8')
  ) as MapDocument;

/** Fill an XYZ template the way deck.gl's TileLayer does. */
const tileUrl = (template: string, z: number, x: number, y: number): string =>
  template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));

describe('wmts template', () => {
  it('maps {TileMatrix}/{TileRow}/{TileCol} onto {z}/{y}/{x}', () => {
    const d: Diagnostic[] = [];
    const out = openWmts(
      {
        type: 'wmts',
        href: 'https://e.org/caps.xml',
        layer: 'L',
        template: 'https://e.org/wmts/L/default/WebMercatorQuad/{TileMatrix}/{TileRow}/{TileCol}.png'
      } as Source,
      'l',
      d
    );
    expect(out.kind).toBe('raster-tiles');
    expect((out as { urlTemplate?: string }).urlTemplate).toBe(
      'https://e.org/wmts/L/default/WebMercatorQuad/{z}/{y}/{x}.png'
    );
  });

  it('fills other placeholders from dimensions, style and tile_matrix_set', () => {
    const { url, unresolved } = fillWmtsTemplate(
      'https://e.org/{Layer}/{Style}/{Time}/{TileMatrixSet}/{TileMatrix}/{TileRow}/{TileCol}.png',
      {
        layer: 'sea-ice',
        style: 'default',
        tile_matrix_set: 'WebMercatorQuad',
        dimensions: { Time: '2026-12-30' }
      }
    );
    expect(unresolved).toEqual([]);
    expect(url).toBe('https://e.org/sea-ice/default/2026-12-30/WebMercatorQuad/{z}/{y}/{x}.png');
  });

  it('skips a wmts source with no template rather than parsing capabilities', () => {
    // "A client with a `template` SHOULD use it and skip the capabilities
    // document; a client without one MUST fetch capabilities or report the
    // layer skipped."
    const d: Diagnostic[] = [];
    const out = openWmts({ type: 'wmts', href: 'https://e.org/caps.xml', layer: 'L' } as Source, 'l', d);
    expect(out.kind).toBe('unsupported');
    expect(d[0]!.kind).toBe('skipped');
    expect(d[0]!.message).toContain('GetCapabilities');
  });

  it('skips rather than fetching a template it could not finish filling', () => {
    const d: Diagnostic[] = [];
    const out = openWmts(
      {
        type: 'wmts',
        href: 'https://e.org/caps.xml',
        layer: 'L',
        template: 'https://e.org/{Elevation}/{TileMatrix}/{TileRow}/{TileCol}.png'
      } as Source,
      'l',
      d
    );
    expect(out.kind).toBe('unsupported');
    expect(d[0]!.kind).toBe('skipped');
    expect(d[0]!.message).toContain('{Elevation}');
  });

  it('skips a matrix set it cannot index', () => {
    const d: Diagnostic[] = [];
    const out = openWmts(
      {
        type: 'wmts',
        href: 'https://e.org/caps.xml',
        layer: 'L',
        tile_matrix_set: 'WorldCRS84Quad',
        template: 'https://e.org/{TileMatrix}/{TileRow}/{TileCol}.png'
      } as Source,
      'l',
      d
    );
    expect(out.kind).toBe('unsupported');
    expect(d[0]!.kind).toBe('skipped');
  });

  it('builds the GIBS sample`s tile URLs', () => {
    // samples/gibs-daily-earth.map.json: the layer's `template` and its `xyz`
    // alternate must address the same tile. Note GIBS serves {z}/{y}/{x}.
    const doc = sample('gibs-daily-earth.map.json');
    const layer = doc.layers!.find((l) => l.id === 'viirs-snpp')!;
    const d: Diagnostic[] = [];
    const out = openWmts(layer.source as never, layer.id, d);
    expect(out.kind).toBe('raster-tiles');
    const template = (out as { urlTemplate?: string }).urlTemplate!;
    expect(tileUrl(template, 3, 4, 2)).toBe(
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_SNPP_CorrectedReflectance_TrueColor/default/default/GoogleMapsCompatible_Level9/3/2/4.jpg'
    );
    // The same tile from the published `xyz` alternate, which is the check
    // that the WMTS row/column order came out the right way round.
    const alt = (layer.source.alternates![0] as { href: string }).href;
    expect(tileUrl(alt, 3, 4, 2)).toBe(tileUrl(template, 3, 4, 2));
    // `GoogleMapsCompatible_Level9` is WebMercatorQuad truncated at 9.
    expect((out as { maxZoom: number }).maxZoom).toBe(9);
  });

  it('resolves the GIBS sample`s templated wmts basemap', async () => {
    const doc = sample('gibs-daily-earth.map.json');
    const built = await buildBasemapStyle(doc);
    const tiles = (
      built.style.sources as { basemap?: { tiles?: string[] } }
    ).basemap?.tiles;
    expect(tiles?.[0]).toBe(
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg'
    );
    expect(built.diagnostics.some((x) => x.kind === 'skipped')).toBe(false);
  });
});

describe('default portrayal for a tiled source', () => {
  it('reports a tiled vector source with no style and no source_layers as skipped', () => {
    // "For a tiled vector source with no `style` and no `source_layers` there
    // is nothing to default to … Reporting the layer skipped with that as the
    // reason is conforming, and is what a client SHOULD do rather than
    // range-read an archive to invent a portrayal."
    const d: Diagnostic[] = [];
    const out = defaultPortrayalFor({ type: 'pmtiles' }, true, 'l', d);
    expect(out).toEqual([]);
    expect(d).toMatchObject([{ kind: 'skipped', construct: 'default portrayal', scope: 'l' }]);
    expect(d[0]!.message).toContain('source_layers');
    expect(d[0]!.message).toContain('style');
  });

  it('applies the portrayal to each named source layer', () => {
    const d: Diagnostic[] = [];
    const out = defaultPortrayalFor(
      { type: 'pmtiles', source_layers: ['roads', 'places'] },
      true,
      'l',
      d
    );
    expect(d).toEqual([]);
    expect(out.map((l) => l['source-layer'])).toEqual([
      'roads', 'roads', 'roads', 'roads',
      'places', 'places', 'places', 'places'
    ]);
    // Ids stay unique, or the second copy would collide with the first.
    expect(new Set(out.map((l) => l.id)).size).toBe(out.length);
  });

  it('gives a feature source the portrayal unchanged', () => {
    const d: Diagnostic[] = [];
    const out = defaultPortrayalFor({ type: 'geojson' }, false, 'l', d);
    expect(d).toEqual([]);
    expect(out.map((l) => l.id)).toEqual([
      'default-fill',
      'default-fill-outline',
      'default-line',
      'default-circle'
    ]);
  });
});

describe('non-canonical delivery', () => {
  it('reports approximated and names the purpose', () => {
    // "When it does take one it SHOULD report the layer approximated naming
    // the purpose", and rendering any delivery but the canonical source is
    // "approximated with a reason naming what changed — not loaded".
    const d: Diagnostic[] = [];
    chooseDelivery(
      {
        type: 'geoparquet',
        href: 'https://e.org/a.parquet',
        alternates: [{ type: 'pmtiles', href: 'https://e.org/a.pmtiles', purpose: 'faster' }]
      } as Source,
      'l',
      d
    );
    const note = d.find((x) => x.construct === 'alternates')!;
    expect(note.kind).toBe('approximated');
    expect(note.message).toContain('faster');
    expect(note.message).toContain('pmtiles');
  });

  it('reports approximated when the canonical source is one it cannot read', () => {
    const d: Diagnostic[] = [];
    const chosen = chooseDelivery(
      {
        type: 'wmts',
        href: 'https://e.org/caps.xml',
        layer: 'L',
        alternates: [{ type: 'xyz', href: 'https://e.org/{z}/{x}/{y}.png', purpose: 'fallback' }]
      } as Source,
      'l',
      d
    );
    expect(chosen!.source.type).toBe('xyz');
    const note = d.find((x) => x.kind === 'approximated')!;
    expect(note.message).toContain('fallback');
  });

  it('says nothing but loaded when the canonical delivery is the one rendered', () => {
    const d: Diagnostic[] = [];
    chooseDelivery(
      {
        type: 'pmtiles',
        href: 'https://e.org/a.pmtiles',
        alternates: [{ type: 'geojson', href: 'https://e.org/a.geojson' }]
      } as Source,
      'l',
      d
    );
    expect(d.every((x) => x.kind === 'loaded')).toBe(true);
  });
});

describe('status vocabulary', () => {
  it('names the member an exclusive group gave the slot to', () => {
    // "`hidden-by-group` … SHOULD name that member."
    const losers = exclusiveGroupLosers({
      map_version: '0.1.0',
      type: 'Map',
      title: 'T',
      groups: [{ id: 'g', visibility_mode: 'exclusive' }],
      layers: [
        { id: 'a', group: 'g', source: { type: 'geojson', href: 'a.json' } },
        { id: 'b', group: 'g', source: { type: 'geojson', href: 'b.json' } },
        { id: 'c', group: 'g', visible: false, source: { type: 'geojson', href: 'c.json' } }
      ]
    });
    expect([...losers]).toEqual([['a', 'b']]);
  });

  it('leaves a layer the reader turned off out of the group report', () => {
    const losers = exclusiveGroupLosers({
      map_version: '0.1.0',
      type: 'Map',
      title: 'T',
      groups: [{ id: 'g', visibility_mode: 'exclusive' }],
      layers: [
        { id: 'a', group: 'g', visible: false, source: { type: 'geojson', href: 'a.json' } },
        { id: 'b', group: 'g', source: { type: 'geojson', href: 'b.json' } }
      ]
    });
    expect(losers.size).toBe(0);
  });
});

describe('cog required core', () => {
  it('reports a resampling it cannot honour rather than quietly using bilinear', () => {
    // "A client that cannot honour one of the four MUST report the layer as
    // approximated, naming it" — `resampling` is one of the four.
    const d: Diagnostic[] = [];
    expect(resampleMethodFor('cubic', 'l', d)).toBe('bilinear');
    expect(d).toMatchObject([{ kind: 'approximated', construct: 'resampling', scope: 'l' }]);
    expect(d[0]!.message).toContain('cubic');
  });

  it('says nothing for the two it does honour', () => {
    const d: Diagnostic[] = [];
    expect(resampleMethodFor('nearest', 'l', d)).toBe('nearest');
    expect(resampleMethodFor('bilinear', 'l', d)).toBe('bilinear');
    expect(resampleMethodFor(undefined, 'l', d)).toBe('bilinear');
    expect(d).toEqual([]);
  });
});

describe('data_type', () => {
  it('names a missing data_type on the types that require it', () => {
    for (const type of ['pmtiles', 'tilejson', 'ogc-tiles']) {
      const d: Diagnostic[] = [];
      reportMissingDataType({ type, href: 'https://e.org/a' } as Source, 'l', d);
      expect(d, type).toMatchObject([{ kind: 'approximated', construct: 'data_type' }]);
    }
  });

  it('says nothing when it is given, or where the type has no such field', () => {
    const d: Diagnostic[] = [];
    reportMissingDataType({ type: 'pmtiles', href: 'a', data_type: 'vector' } as Source, 'l', d);
    reportMissingDataType({ type: 'geojson', href: 'a' } as Source, 'l', d);
    reportMissingDataType({ type: 'xyz', href: 'a' } as Source, 'l', d);
    expect(d).toEqual([]);
  });
});

describe('skipped versus failed', () => {
  const layer = (source: Source) => ({ id: 'l', source });

  it('calls an unsupported source type skipped: a fact about this client', () => {
    // "`skipped` and `failed` are separate because one is a fact about the
    // client and the other a fact about the server."
    const d: Diagnostic[] = [];
    return resolveSource(layer({ type: 'rasterfoo' } as unknown as Source), d).then((out) => {
      expect(out.kind).toBe('unsupported');
      expect(d.every((x) => x.kind === 'skipped')).toBe(true);
    });
  });

  it('calls a 404 failed: a fact about the server', async () => {
    const d: Diagnostic[] = [];
    const out = await resolveSource(
      layer({ type: 'tilejson', href: 'https://e.org/t.json', data_type: 'raster' } as Source),
      d,
      async () => ({ ok: false, status: 404, statusText: 'Not Found' }) as Response
    );
    expect(out.kind).toBe('unsupported');
    expect(d.some((x) => x.kind === 'failed')).toBe(true);
    expect(d.some((x) => x.kind === 'skipped')).toBe(false);
  });

  it('calls a thrown load error failed, and never loses the layer silently', async () => {
    const d: Diagnostic[] = [];
    const out = await resolveSource(
      layer({ type: 'geojson', href: 'https://e.org/a.geojson' } as Source),
      d,
      async () => {
        throw new Error('CORS');
      }
    );
    expect(out.kind).toBe('unsupported');
    const failures = d.filter((x) => x.kind === 'failed');
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.some((x) => x.message.includes('CORS'))).toBe(true);
  });
});

describe('degraded placement', () => {
  const doc = (basemap?: unknown): MapDocument =>
    ({ layers: [], ...(basemap ? { basemap } : {}) }) as unknown as MapDocument;
  const withBasemap = doc({ id: 'b', source: { type: 'xyz', href: 'https://e.org/{z}/{x}/{y}.png' } });

  it('reports the overlaid canvas as approximated when there is a basemap', () => {
    // "Such a client MUST place every overlay above the whole basemap and MUST
    // report each affected layer as approximated with a reason saying the slot
    // could not be honoured."
    const d = placementDiagnostics(withBasemap, false, undefined);
    expect(d).toMatchObject([{ scope: 'map', kind: 'approximated', construct: 'slot' }]);
    expect(d[0]!.message).toContain('below-labels');
  });

  it('reports nothing at all on a basemap-less map', () => {
    // "With no `basemap` in the document there are no labels for below-labels
    // to be below … a client MUST NOT report `slot` degraded on a basemap-less
    // map." Read literally the rule above "fires on every overlay of every
    // basemap-less map, which trains readers to ignore the report".
    expect(placementDiagnostics(doc(), false, undefined)).toEqual([]);
    expect(placementDiagnostics(doc(), true, undefined)).toEqual([]);
    expect(placementDiagnostics(doc(), true, 'labels')).toEqual([]);
  });

  it('notes a missing label boundary only when a basemap could have had one', () => {
    expect(placementDiagnostics(withBasemap, true, undefined)).toMatchObject([
      { kind: 'loaded', construct: 'slot' }
    ]);
    expect(placementDiagnostics(withBasemap, true, 'labels')).toEqual([]);
  });
});

describe('source_layers binding', () => {
  const layerWith = (sourceLayers?: string[]) =>
    ({
      id: 'l',
      source: {
        type: 'xyz',
        href: 'https://e.org/{z}/{x}/{y}.pbf',
        format: 'mvt',
        ...(sourceLayers ? { source_layers: sourceLayers } : {})
      }
    }) as unknown as MapLayer;

  const translated = (sourceLayers: Array<string | undefined>) =>
    prepareStyleLayers(
      layerWith(),
      sourceLayers.map((sl, i) => ({
        id: `s${i}`,
        type: 'line',
        source: 'src',
        ...(sl ? { 'source-layer': sl } : {})
      })) as never
    );

  it('makes `source_layers` the restriction, without fetching anything', async () => {
    // "`source_layers`, when present, is authoritative: a client MUST restrict
    // binding to it without fetching anything, which is the whole reason to
    // publish it."
    const d: Diagnostic[] = [];
    const out = await resolveSource(layerWith(['roads']), d, async () => {
      throw new Error('no fetch should happen');
    });
    expect(out.kind).toBe('vector-tiles');
    expect((out as { availableLayers?: string[] }).availableLayers).toEqual(['roads']);
  });

  it('keeps a style layer that names no source-layer at all', () => {
    // "A style layer naming no `source-layer` at all is kept, even under a
    // `source_layers` restriction … an unbound layer is the one that loses the
    // map."
    const [t] = translated([undefined]);
    expect(bindSourceLayer(t!, ['roads'])).toBeUndefined();
    expect(unboundStyleLayers(translated([undefined]), ['roads'])).toEqual([]);
  });

  it('counts the stylesheet layers the restriction left unbound', () => {
    // "Clients SHOULD report how many of the stylesheet's layers the
    // restriction left unbound."
    const ts = translated(['roads', 'buildings', 'places', undefined]);
    expect(unboundStyleLayers(ts, ['roads'])).toEqual(['buildings', 'places']);
    expect(unboundStyleLayers(ts, undefined)).toEqual([]);
  });
});

describe('ogc-tiles', () => {
  const tileset = (links: unknown[], fetched: string[] = []) =>
    (async (u: string) => {
      fetched.push(u);
      return { ok: true, json: async () => ({ links }) } as unknown as Response;
    });

  const source = (over: Record<string, unknown> = {}) =>
    ({ type: 'ogc-tiles', href: 'https://e.org/tiles/WebMercatorQuad', data_type: 'raster', ...over }) as never;

  it('picks the templated `item` link by relation, past an untemplated one', async () => {
    // "clients MUST read the templated `item` link — the first `item` link
    // whose href carries {tileMatrix}/{tileRow}/{tileCol} (or the XYZ
    // spelling) — and MUST NOT guess a path from `href`."
    const d: Diagnostic[] = [];
    const out = await openOgcTiles(
      source(),
      'l',
      d,
      tileset([
        { rel: 'self', href: 'https://e.org/tiles/WebMercatorQuad' },
        { rel: 'item', href: 'https://e.org/tiles/WebMercatorQuad/metadata.json' },
        { rel: 'item', href: '{tileMatrix}/{tileRow}/{tileCol}.png', templated: true }
      ])
    );
    expect(out.kind).toBe('raster-tiles');
    // The braces survive `new URL`, which would otherwise percent-encode them
    // and hand TileLayer a template with nothing left to fill.
    expect((out as { urlTemplate?: string }).urlTemplate).toBe(
      'https://e.org/tiles/{z}/{y}/{x}.png'
    );
  });

  it('skips the layer when no `item` link is templated, rather than guessing', async () => {
    const d: Diagnostic[] = [];
    const out = await openOgcTiles(
      source(),
      'l',
      d,
      tileset([{ rel: 'item', href: 'https://e.org/tiles/WebMercatorQuad/0/0/0.png' }])
    );
    expect(out.kind).toBe('unsupported');
    expect((out as { status?: string }).status).toBeUndefined(); // defaults to skipped
    expect((out as { reason: string }).reason).toContain('MUST NOT guess');
  });

  it('skips a matrix set it cannot index, naming it, and fetches nothing', async () => {
    // "For any other `tile_matrix_set`, a client without a real
    // tile-matrix-set implementation MAY report the layer skipped naming the
    // matrix set, which is the conforming answer rather than drawing tiles in
    // the wrong places."
    const d: Diagnostic[] = [];
    const out = await openOgcTiles(
      source({ tile_matrix_set: 'EuropeanETRS89_LAEAQuad' }),
      'l',
      d,
      async () => {
        throw new Error('no fetch should happen');
      }
    );
    expect(out.kind).toBe('unsupported');
    expect((out as { reason: string }).reason).toContain('EuropeanETRS89_LAEAQuad');
  });
});
