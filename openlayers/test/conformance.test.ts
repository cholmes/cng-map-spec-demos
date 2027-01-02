/**
 * Conformance tests for the gaps a spec review found against
 * ~/repos/cng-map-spec/README.md: a `view.bbox`-only camera, degraded
 * `slot` placement, the `data_type` precedence rule, the template brace
 * carve-out, the reserved `cng:label-boundary` id, `wmts.template`,
 * unregistered projections, `cog` CRS and resampling, the `groups` tree,
 * and the status vocabulary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type OlMap from 'ol/Map.js';
import View from 'ol/View.js';
import { toLonLat, get as getProjection } from 'ol/proj.js';
import TileLayer from 'ol/layer/Tile.js';
import XYZ from 'ol/source/XYZ.js';
import { applyView } from '../src/view.js';
import { labelSplit, findLabelBoundaryLayer, LABEL_BOUNDARY_ID, type GlStyleLayerLite } from '../src/basemap.js';
import { resolveHref, restoreTemplateBraces } from '../src/resolve.js';
import { buildGroupTree, applyGroupExclusivity } from '../src/groups.js';
import { resolvedProjectionCode, projectionWarnings, isProjectionRegistered } from '../src/projection.js';
import { wmtsTemplateToXyz } from '../src/sources/wmts.js';
import { buildSourceLayer, statusOfError } from '../src/sources/index.js';
import { buildTilejsonSource } from '../src/sources/tilejson.js';
import { templatedItemLink, isWebMercatorQuadLike } from '../src/sources/ogcTiles.js';
import type { MapDocument } from '../src/types.js';

/** A map stand-in with a size, which is all `applyView` touches. */
function fakeMap(size: [number, number] | undefined = [800, 600]): OlMap {
  let view: View | undefined;
  return {
    setView: (v: View) => {
      view = v;
    },
    getView: () => view,
    getSize: () => size,
  } as unknown as OlMap;
}

function doc(extra: Partial<MapDocument> = {}): MapDocument {
  return { map_version: '0.1.0', type: 'Map', title: 'Test Map', ...extra };
}

// --- 1. view.bbox ---

test('a bbox-only view is fitted instead of crashing on a missing center', () => {
  const map = fakeMap();
  const warnings = applyView(map, doc({ view: { bbox: [-80, 17, -73, 22] } }));
  assert.deepEqual(warnings, []);
  const view = map.getView();
  const [lon, lat] = toLonLat(view.getCenter()!, view.getProjection());
  assert.ok(Math.abs(lon - -76.5) < 0.01, `center lon ${lon}`);
  assert.ok(Math.abs(lat - 19.5) < 0.2, `center lat ${lat}`);
  assert.ok(view.getZoom()! > 5, `zoom ${view.getZoom()}`);
});

test('view.bbox wins over center/zoom when both are present', () => {
  const map = fakeMap();
  applyView(map, doc({ view: { bbox: [10, 45, 12, 47], center: [-122.5, 45.5], zoom: 12 } }));
  const [lon] = toLonLat(map.getView().getCenter()!, map.getView().getProjection());
  assert.ok(lon > 9 && lon < 13, `the bbox center, not the center field: ${lon}`);
});

test('view.bearing applies to a bbox view as well as a center/zoom one', () => {
  for (const view of [{ bbox: [10, 45, 12, 47] as [number, number, number, number], bearing: 90 }, { center: [0, 0] as [number, number], zoom: 4, bearing: 90 }]) {
    const map = fakeMap();
    applyView(map, doc({ view }));
    assert.ok(Math.abs(map.getView().getRotation() - -Math.PI / 2) < 1e-9);
  }
});

test('view.pitch is reported approximated once, and does not fail the map', () => {
  const map = fakeMap();
  const warnings = applyView(map, doc({ view: { center: [0, 0], zoom: 3, pitch: 45 } }));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /view\.pitch.*2D/s);
  assert.equal(map.getView().getZoom(), 3);
});

// --- 2 & 7. label boundary and degraded placement ---

test('findLabelBoundaryLayer prefers the reserved cng:label-boundary id over the text-field heuristic', () => {
  const layers: GlStyleLayerLite[] = [
    { id: 'bg', type: 'background' },
    { id: 'poi-label', type: 'symbol', source: 'pois', layout: { 'text-field': '{name}' } },
    { id: LABEL_BOUNDARY_ID, type: 'symbol', source: 'pois' },
  ];
  assert.equal(findLabelBoundaryLayer(layers)?.id, LABEL_BOUNDARY_ID);
});

test('labelSplit finds an exact seam when the boundary starts its run', () => {
  const layers: GlStyleLayerLite[] = [
    { id: 'bg', type: 'background' },
    { id: 'water', type: 'fill', source: 'base' },
    { id: 'labels', type: 'symbol', source: 'labels', layout: { 'text-field': '{name}' } },
  ];
  const result = labelSplit(layers, 3);
  assert.equal(result.labelSplitIndex, 2);
  assert.equal(result.placementDegraded, undefined);
});

test('labelSplit plans a split (never a wrong-seam splice) when the boundary is buried in a merged run (the Liberty shape)', () => {
  // 1 background + 1 standalone source + a 109-layer run whose labels sit
  // at the end: ol-mapbox-style produces 3 OL layers, run sizes 1/1/109.
  const layers: GlStyleLayerLite[] = [
    { id: 'bg', type: 'background' },
    { id: 'hillshade', type: 'raster', source: 'terrain' },
    ...Array.from({ length: 88 }, (_, i) => ({ id: `fill-${i}`, type: 'fill', source: 'openmaptiles' })),
    { id: 'label-0', type: 'symbol', source: 'openmaptiles', layout: { 'text-field': '{name}' } },
    ...Array.from({ length: 20 }, (_, i) => ({ id: `label-${i + 1}`, type: 'symbol', source: 'openmaptiles' })),
  ];
  const result = labelSplit(layers, 3);
  // The plan: cut OL layer 2 at the boundary — 88 fills stay, the 21
  // label layers (boundary first) move to a new layer sharing the source.
  assert.equal(result.split?.olLayerIndex, 2);
  assert.equal(result.split?.belowIds.length, 88);
  assert.equal(result.split?.labelIds.length, 21);
  assert.equal(result.split?.labelIds[0], 'label-0');
  assert.ok(result.split!.belowIds.every((id) => id.startsWith('fill-')));
  // The fallback, should carrying the plan out fail: degraded, above the
  // whole basemap, never spliced at a wrong seam.
  assert.equal(result.labelSplitIndex, 3, 'fallback: every overlay goes above the whole basemap');
  assert.match(result.placementDegraded!, /could not be honoured/);
  assert.match(result.placementDegraded!, /above the whole basemap/);
});

test('labelSplit stays purely degraded when the runs do not map onto the OL layers', () => {
  const layers: GlStyleLayerLite[] = [
    { id: 'fill', type: 'fill', source: 'base' },
    { id: 'label', type: 'symbol', source: 'base', layout: { 'text-field': '{name}' } },
  ];
  // olLayerCount 2 disagrees with the single run: no way to locate the
  // merged layer, so no split plan.
  const result = labelSplit(layers, 2);
  assert.equal(result.split, undefined);
  assert.equal(result.labelSplitIndex, 2);
  assert.match(result.placementDegraded!, /could not be honoured/);
});

test('labelSplit does not call a label-less basemap degraded', () => {
  const result = labelSplit([{ id: 'bg', type: 'background' }, { id: 'water', type: 'fill', source: 's' }], 2);
  assert.equal(result.labelSplitIndex, 2);
  assert.equal(result.placementDegraded, undefined);
});

// --- 5. data_type precedence: the service's own metadata wins ---

test('a TileJSON advertising vector_layers beats a declared data_type of raster, with a warning', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({ tiles: ['https://e.com/{z}/{x}/{y}.pbf'], vector_layers: [{ id: 'roads' }] }),
  })) as unknown as typeof fetch;
  try {
    const built = await buildTilejsonSource(
      { type: 'tilejson', href: 'https://e.com/t.json', data_type: 'raster' },
      { projection: 'EPSG:3857' },
    );
    assert.equal(built.isData, true, 'rendered as vector: what the data actually is');
    assert.deepEqual(built.sourceLayers, ['roads']);
    assert.match(built.warnings.join(' '), /the service's own metadata wins/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('raster TileJSON is built from the one fetched document — ready immediately, no second fetch to fail', async () => {
  const { default: XYZ } = await import('ol/source/XYZ.js');
  const { default: TileLayer } = await import('ol/layer/Tile.js');
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches++;
    return {
      ok: true,
      json: async () => ({
        tiles: ['https://e.com/raster/{z}/{x}/{y}.png'],
        minzoom: 7,
        maxzoom: 18,
        bounds: [6.6, 35.4, 18.8, 47.2],
      }),
    };
  }) as unknown as typeof fetch;
  try {
    const built = await buildTilejsonSource(
      { type: 'tilejson', href: 'https://e.com/t.json', data_type: 'raster' },
      { projection: 'EPSG:3857' },
    );
    assert.equal(fetches, 1, 'exactly one fetch of the TileJSON: ol/source/TileJSON would have made a second');
    assert.ok(built.layer instanceof TileLayer);
    const source = (built.layer as InstanceType<typeof TileLayer>).getSource();
    assert.ok(source instanceof XYZ, 'an XYZ built from the parsed document, not a refetching TileJSON source');
    assert.equal(source.getState(), 'ready', 'ready at construction: nothing left to race or rate-limit');
    assert.deepEqual((source as InstanceType<typeof XYZ>).getUrls(), ['https://e.com/raster/{z}/{x}/{y}.png']);
    assert.equal(source.getTileGrid()!.getMinZoom(), 7);
    assert.equal(source.getTileGrid()!.getMaxZoom(), 18);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('raster TileJSON with scheme tms flips the y template for OL', async () => {
  const { default: TileLayer } = await import('ol/layer/Tile.js');
  const { default: XYZ } = await import('ol/source/XYZ.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({ tiles: ['https://e.com/tms/{z}/{x}/{y}.png'], scheme: 'tms' }),
  })) as unknown as typeof fetch;
  try {
    const built = await buildTilejsonSource({ type: 'tilejson', href: 'https://e.com/t.json' }, { projection: 'EPSG:3857' });
    const source = (built.layer as InstanceType<typeof TileLayer>).getSource() as InstanceType<typeof XYZ>;
    assert.deepEqual(source.getUrls(), ['https://e.com/tms/{z}/{x}/{-y}.png']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- 6. the template brace carve-out ---

test('resolveHref restores percent-encoded template braces, in either case', () => {
  assert.equal(
    resolveHref('tiles/{z}/{x}/{y}.png', 'https://example.com/maps/x.map.json'),
    'https://example.com/maps/tiles/{z}/{x}/{y}.png',
  );
  assert.equal(
    resolveHref('t/{TileMatrix}/{TileRow}/{TileCol}.png', 'https://example.com/w/x.map.json'),
    'https://example.com/w/t/{TileMatrix}/{TileRow}/{TileCol}.png',
  );
  assert.equal(restoreTemplateBraces('https://e.com/%7bz%7d/%7BX%7D'), 'https://e.com/{z}/{X}');
});

// --- 11. wmts.template skips the capabilities fetch ---

test('a wmts template becomes an XYZ template, with dimensions filled in', () => {
  const { url, unresolved } = wmtsTemplateToXyz(
    'https://e.com/wmts/{Layer}/{TileMatrixSet}/{Time}/{TileMatrix}/{TileRow}/{TileCol}.png',
    { type: 'wmts', href: 'https://e.com/wmts', layer: 'basemap', tile_matrix_set: 'WebMercatorQuad', dimensions: { Time: '2024-01-01' } },
  );
  assert.equal(url, 'https://e.com/wmts/basemap/WebMercatorQuad/2024-01-01/{z}/{y}/{x}.png');
  assert.deepEqual(unresolved, []);
});

test('a wmts template with an unfillable placeholder reports it rather than fetching a broken URL', () => {
  const { unresolved } = wmtsTemplateToXyz('https://e.com/{Time}/{TileMatrix}/{TileRow}/{TileCol}.png', {
    type: 'wmts',
    href: 'https://e.com/wmts',
    layer: 'l',
  });
  assert.deepEqual(unresolved, ['Time']);
});

test('a wmts source with a template builds without fetching GetCapabilities', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('capabilities should not be fetched when a template is given');
  }) as unknown as typeof fetch;
  try {
    const built = await buildSourceLayer(
      {
        type: 'wmts',
        href: 'https://e.com/wmts?SERVICE=WMTS&REQUEST=GetCapabilities',
        layer: 'basemap',
        template: 'https://e.com/wmts/basemap/{TileMatrix}/{TileRow}/{TileCol}.png',
      },
      { projection: 'EPSG:3857' },
    );
    assert.ok(built.layer instanceof TileLayer);
    assert.ok((built.layer as TileLayer<XYZ>).getSource() instanceof XYZ);
    assert.equal(built.isData, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- 9 & 10. projections: unregistered codes never crash a View ---

test('an unregistered projection falls back to EPSG:3857 and is reported approximated', () => {
  assert.equal(isProjectionRegistered('EPSG:28992'), false);
  assert.equal(resolvedProjectionCode('EPSG:28992'), 'EPSG:3857');
  assert.equal(resolvedProjectionCode({ code: 'EPSG:28992', def: '+proj=sterea' }), 'EPSG:3857');
  const warnings = projectionWarnings('EPSG:28992');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /approximated.*EPSG:28992.*EPSG:3857/s);
});

test('a bare unregistered projection does not throw when the View is built', () => {
  const map = fakeMap();
  assert.doesNotThrow(() => applyView(map, doc({ projection: 'EPSG:28992', view: { center: [5, 52], zoom: 8 } })));
  assert.equal(map.getView().getProjection().getCode(), 'EPSG:3857');
});

test('a registered projection is honoured as written', () => {
  assert.ok(getProjection('EPSG:4326'));
  assert.equal(resolvedProjectionCode('EPSG:4326'), 'EPSG:4326');
  assert.deepEqual(projectionWarnings('EPSG:4326'), []);
});

test('a cog whose source crs OL cannot resolve is skipped with the CRS as the reason, before any range read', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('the GeoTIFF must not be fetched: the CRS already decided it');
  }) as unknown as typeof fetch;
  try {
    await assert.rejects(
      () => buildSourceLayer({ type: 'cog', href: 'https://e.com/a.tif', crs: 'EPSG:28992' }, { projection: 'EPSG:3857' }),
      (err: Error) => {
        assert.match(err.message, /EPSG:28992/);
        assert.equal(statusOfError(err), 'skipped');
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a UTM cog is not skipped: OL 10 resolves EPSG:326xx through its UTM projection factory', () => {
  assert.equal(isProjectionRegistered('EPSG:32633'), true);
});

// --- 13 & 14. statuses and the groups tree ---

test('an unsupported source type is skipped, a broken fetch is failed', async () => {
  await assert.rejects(
    () => buildSourceLayer({ type: 'zarr' } as never, { projection: 'EPSG:3857' }),
    (err: Error) => statusOfError(err) === 'skipped',
  );
  await assert.rejects(
    () => buildSourceLayer({ type: 'local', name: 'rivers.shp' }, { projection: 'EPSG:3857' }),
    (err: Error) => statusOfError(err) === 'skipped',
  );
  assert.equal(statusOfError(new Error('404')), 'failed');
});

test('applyGroupExclusivity reports hidden-by-group naming the member that took the slot', () => {
  const made = ['a', 'b', 'c'].map((id) => {
    const layer = new TileLayer({ source: new XYZ({ url: 'https://e.com/{z}/{x}/{y}.png' }) });
    layer.set('cng-id', id);
    layer.set('cng-group', 'basemaps');
    return layer;
  });
  const map = { getLayers: () => ({ getArray: () => made }) } as unknown as OlMap;
  const statuses = applyGroupExclusivity(map, [{ id: 'basemaps', visibility_mode: 'exclusive' }]);
  assert.deepEqual(statuses.map((s) => s.layerId), ['a', 'b']);
  assert.ok(statuses.every((s) => s.status === 'hidden-by-group'));
  assert.match(statuses[0].reason!, /gave the slot to "c"/);
  assert.deepEqual(made.map((l) => l.getVisible()), [false, false, true]);
});

test('buildGroupTree reads parent pointers as a tree', () => {
  const { roots, warnings } = buildGroupTree([
    { id: 'root' },
    { id: 'child', parent: 'root' },
    { id: 'grandchild', parent: 'child' },
    { id: 'orphan', parent: 'nobody' },
  ]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(roots.map((n) => n.group.id), ['root', 'orphan']);
  assert.deepEqual(roots[0].children.map((n) => n.group.id), ['child']);
  assert.deepEqual(roots[0].children[0].children.map((n) => n.group.id), ['grandchild']);
});

test('buildGroupTree breaks a parent cycle to the top level with one map-level warning', () => {
  const { roots, warnings } = buildGroupTree([
    { id: 'a', parent: 'b' },
    { id: 'b', parent: 'a' },
    { id: 'fine' },
  ]);
  assert.deepEqual(roots.map((n) => n.group.id).sort(), ['a', 'b', 'fine']);
  assert.equal(warnings.length, 1, 'one warning, not one per group');
  assert.match(warnings[0], /reachable from themselves through "parent"/);
  assert.match(warnings[0], /"a"/);
  assert.match(warnings[0], /"b"/);
});

test('buildGroupTree terminates on a self-parenting group', () => {
  const { roots, warnings } = buildGroupTree([{ id: 'loop', parent: 'loop' }]);
  assert.deepEqual(roots.map((n) => n.group.id), ['loop']);
  assert.equal(warnings.length, 1);
});

// --- ogc-tiles: the template comes from the templated `item` link ---

function stubTileset(tileset: unknown): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, json: async () => tileset })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test('templatedItemLink picks the first item link with a tile template, by relation and not by position', () => {
  const link = templatedItemLink([
    { rel: 'self', href: 'https://e.com/tiles/WebMercatorQuad' },
    { rel: 'item', href: 'https://e.com/tiles/WebMercatorQuad/metadata.json' }, // item, but not templated
    { rel: 'http://www.opengis.net/def/rel/ogc/1.0/tiling-scheme', href: 'https://e.com/tms/{tileMatrix}/{tileRow}/{tileCol}' },
    { rel: 'item', href: 'https://e.com/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}.pbf' },
    { rel: 'item', href: 'https://e.com/other/{z}/{y}/{x}.pbf' },
  ]);
  assert.equal(link?.href, 'https://e.com/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}.pbf');
});

test('templatedItemLink accepts the XYZ spelling and the WMTS-era casing', () => {
  assert.ok(templatedItemLink([{ rel: 'item', href: 'https://e.com/{z}/{y}/{x}.pbf' }]));
  assert.ok(templatedItemLink([{ rel: 'item', href: 'https://e.com/{TileMatrix}/{TileRow}/{TileCol}.pbf' }]));
  assert.equal(templatedItemLink([{ rel: 'item', href: 'https://e.com/tiles.json' }]), undefined);
  assert.equal(templatedItemLink(undefined), undefined);
});

test('isWebMercatorQuadLike accepts WebMercatorQuad and its URI form, rejects the other matrix sets', () => {
  assert.equal(isWebMercatorQuadLike('WebMercatorQuad'), true);
  assert.equal(isWebMercatorQuadLike('http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad'), true);
  assert.equal(isWebMercatorQuadLike('GoogleMapsCompatible'), true);
  assert.equal(isWebMercatorQuadLike('WorldCRS84Quad'), false);
  assert.equal(isWebMercatorQuadLike('WorldMercatorWGS84Quad'), false);
  assert.equal(isWebMercatorQuadLike(undefined), false);
});

test('an ogc-tiles tileset with no templated item link is skipped, not guessed at from the href', async () => {
  const restore = stubTileset({
    dataType: 'vector',
    tileMatrixSetId: 'WebMercatorQuad',
    links: [
      { rel: 'self', href: 'https://e.com/collections/c/tiles/WebMercatorQuad' },
      { rel: 'item', href: 'https://e.com/collections/c/tiles/WebMercatorQuad/info.json' },
    ],
  });
  try {
    await assert.rejects(
      () => buildSourceLayer({ type: 'ogc-tiles', href: 'https://e.com/collections/c/tiles/WebMercatorQuad' }, { projection: 'EPSG:3857' }),
      (err: Error) => {
        assert.equal(statusOfError(err), 'skipped');
        assert.match(err.message, /no templated "item" link/);
        assert.match(err.message, /link relations present: self, item/);
        return true;
      },
    );
  } finally {
    restore();
  }
});

test('an ogc-tiles tileset in a non-WebMercatorQuad matrix set is skipped, with the matrix set named', async () => {
  const restore = stubTileset({
    dataType: 'vector',
    tileMatrixSetURI: 'http://www.opengis.net/def/tilematrixset/OGC/1.0/WorldCRS84Quad',
    links: [{ rel: 'item', href: 'https://e.com/c/tiles/WorldCRS84Quad/{tileMatrix}/{tileRow}/{tileCol}.pbf' }],
  });
  try {
    await assert.rejects(
      () => buildSourceLayer({ type: 'ogc-tiles', href: 'https://e.com/c/tiles/WorldCRS84Quad' }, { projection: 'EPSG:3857' }),
      (err: Error) => {
        assert.equal(statusOfError(err), 'skipped');
        assert.match(err.message, /WorldCRS84Quad/);
        assert.match(err.message, /wrong places/);
        return true;
      },
    );
  } finally {
    restore();
  }
});

test('an ogc-tiles tileset with a templated item link in WebMercatorQuad builds, data_type from the service', async () => {
  const restore = stubTileset({
    dataType: 'vector',
    tileMatrixSetId: 'WebMercatorQuad',
    links: [{ rel: 'item', href: 'https://e.com/c/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}.pbf' }],
  });
  try {
    const built = await buildSourceLayer(
      { type: 'ogc-tiles', href: 'https://e.com/c/tiles/WebMercatorQuad', data_type: 'raster' },
      { projection: 'EPSG:3857' },
    );
    assert.equal(built.isData, true, 'the tileset says vector, and the service wins');
    assert.match(built.warnings.join(' '), /the service's own metadata wins/);
  } finally {
    restore();
  }
});

test('an unreadable ogc-tiles tileset resource is failed: the template is only in its links', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false, status: 404, json: async () => ({}) })) as unknown as typeof fetch;
  try {
    await assert.rejects(
      () => buildSourceLayer({ type: 'ogc-tiles', href: 'https://e.com/gone' }, { projection: 'EPSG:3857' }),
      (err: Error) => {
        assert.equal(statusOfError(err), 'failed');
        assert.match(err.message, /could not read the tileset resource/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
