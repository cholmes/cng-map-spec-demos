import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundsAsWgs84, looksProjected, mercatorToWgs84, sameCatalog, TileService, withPreset } from '../src/tile-service.ts';
import { customBasemap, matchBasemap } from '../src/basemaps.ts';

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const ROOT = {
  catalogs: [
    { id: 'anncsu', index: 'x', tilesets: 2, title: 'Indirizzi' },
    { id: 'all-the-places', index: 'x', tilesets: 1, title: 'All The Places' },
    { id: 'agea-it-aerial-ortho', index: 'x', tilesets: 0, title: 'AGEA' },
  ],
};

const INDEXES: Record<string, unknown> = {
  anncsu: {
    catalog_url: 'https://pub-abc.r2.dev/catalog.json',
    tilesets: [{ id: 'anncsu/indirizzi', kind: 'vector', collection_id: 'indirizzi', tilejson_url: 'https://t/vector/anncsu/indirizzi/tilejson.json', layers: ['addresses'] }],
    styles: [{ id: 'style-indirizzi', collection_path: 'indirizzi', is_default: true, url: 'https://t/styles/anncsu/indirizzi/style-indirizzi.json' }],
    rasters: [],
  },
  'all-the-places': {
    catalog_url: 'https://data.source.coop/portolan-mirrors/all-the-places/catalog.json',
    tilesets: [{ id: 'all-the-places/places', kind: 'vector', collection_id: 'places', tilejson_url: 'https://t/vector/all-the-places/places/tilejson.json', layers: ['places'] }],
    styles: [
      { id: 'theme', collection_path: 'places', is_default: true, url: 'https://t/styles/all-the-places/places/theme.json' },
      { id: 'brands', collection_path: 'places', url: 'https://t/styles/all-the-places/places/brands.json' },
      { id: 'other', collection_path: 'spiders', url: 'https://t/styles/all-the-places/spiders/x.json' },
    ],
    rasters: [],
  },
  'agea-it-aerial-ortho': {
    catalog_url: 'https://data.source.coop/portolan-mirrors/agea-it-aerial-ortho/catalog.json',
    tilesets: [],
    styles: [],
    rasters: [
      {
        id: 'agea-it-aerial-ortho/orthophoto-mosaic',
        kind: 'zarr',
        presets: ['natural'],
        tiles_url: 'https://t/raster/agea-it-aerial-ortho/orthophoto-mosaic/{preset}/{z}/{x}/{y}.png',
        bounds: [732113.86, 4227273.41, 2072513.59, 5959030.72],
      },
    ],
  },
};

function service(): { svc: TileService; calls: string[] } {
  const calls: string[] = [];
  const svc = new TileService({
    root: 'https://t',
    fetch: async (url) => {
      calls.push(url);
      if (url === 'https://t/index.json') return json(ROOT);
      const id = /\/catalogs\/([^/]+)\/index\.json$/.exec(url)?.[1];
      const body = id ? INDEXES[decodeURIComponent(id)] : undefined;
      return body ? json(body) : new Response('no', { status: 404 });
    },
  });
  return { svc, calls };
}

test('sameCatalog ignores trailing catalog.json and case', () => {
  assert.equal(sameCatalog('https://h/a/catalog.json', 'https://h/a/'), true);
  assert.equal(sameCatalog('https://H/a/catalog.json', 'http://h/a/catalog.json'), true);
  assert.equal(sameCatalog('https://h/a/catalog.json', 'https://h/b/catalog.json'), false);
  assert.equal(sameCatalog(undefined, 'https://h/a/'), false);
  assert.equal(sameCatalog('https://h/a/', undefined), false);
});

test('a collection is matched to its tileset, default style first', async () => {
  const { svc, calls } = service();
  const match = await svc.match('https://data.source.coop/portolan-mirrors/all-the-places/catalog.json', 'places');
  assert.ok(match);
  assert.equal(match.catalog.id, 'all-the-places');
  assert.equal(match.tileset?.tilejson_url, 'https://t/vector/all-the-places/places/tilejson.json');
  // Only the collection's own styles come back.
  assert.deepEqual(match.styles.map((s) => s.id), ['theme', 'brands']);
  assert.equal(match.styles.find((s) => s.is_default)?.id, 'theme');
  // The root index is fetched once; the id hint keeps the probing cheap.
  assert.equal(calls.filter((c) => c.endsWith('/index.json') && c.includes('/catalogs/')).length, 1);
});

test('the root index and each catalog index are fetched at most once', async () => {
  const { svc, calls } = service();
  await svc.match('https://data.source.coop/portolan-mirrors/all-the-places/catalog.json', 'places');
  await svc.match('https://data.source.coop/portolan-mirrors/all-the-places/catalog.json', 'places');
  assert.equal(calls.filter((c) => c === 'https://t/index.json').length, 1);
  assert.equal(calls.filter((c) => c.includes('/catalogs/all-the-places/')).length, 1);
});

test('a catalog the service does not host does not match', async () => {
  const { svc } = service();
  assert.equal(await svc.match('https://elsewhere.example/catalog.json', 'x'), null);
});

test('a Zarr raster collection is addable through the raster branch', async () => {
  const { svc } = service();
  const match = await svc.match('https://data.source.coop/portolan-mirrors/agea-it-aerial-ortho/catalog.json', 'orthophoto-mosaic');
  assert.ok(match);
  assert.equal(match.tileset, undefined);
  assert.equal(match.rasters.length, 1);
  const raster = match.rasters[0];
  assert.deepEqual(raster?.presets, ['natural']);
  assert.equal(
    withPreset(raster?.tiles_url ?? '', 'natural'),
    'https://t/raster/agea-it-aerial-ortho/orthophoto-mosaic/natural/{z}/{x}/{y}.png',
  );
});

test('projected bounds are detected and reprojected', () => {
  assert.equal(looksProjected([732113.86, 4227273.41, 2072513.59, 5959030.72]), true);
  assert.equal(looksProjected([6.7, 35.5, 18.6, 47.08]), false);
  assert.equal(looksProjected(undefined), false);
  const box = mercatorToWgs84([732113.86, 4227273.41, 2072513.59, 5959030.72]);
  assert.ok(box[0] > 6.5 && box[0] < 6.6, `west ${box[0]}`);
  assert.ok(box[3] > 47 && box[3] < 47.2, `north ${box[3]}`);
  // Degrees are passed straight through.
  assert.deepEqual(boundsAsWgs84([6.7, 35.5, 18.6, 47.08]), [6.7, 35.5, 18.6, 47.08]);
  assert.equal(boundsAsWgs84([1, 2]), undefined);
});

test('custom basemaps become ordinary basemap Layer Objects', () => {
  const style = customBasemap({ kind: 'maplibre-style', href: 'https://h/style.json' });
  assert.ok(style.ok);
  assert.equal(style.layer.id, 'basemap');
  assert.equal(style.layer.source.type, 'maplibre-style');
  assert.equal(style.layer.title, 'h');

  const xyz = customBasemap({ kind: 'xyz', href: 'https://h/{z}/{x}/{y}.png', title: 'Mine' });
  assert.ok(xyz.ok);
  assert.equal(xyz.layer.title, 'Mine');

  assert.equal(customBasemap({ kind: 'xyz', href: 'https://h/tiles.png' }).ok, false);
  assert.equal(customBasemap({ kind: 'wmts', href: 'https://h/wmts' }).ok, false);
  assert.equal(customBasemap({ kind: 'maplibre-style', href: 'ftp://h/s.json' }).ok, false);

  const wmts = customBasemap({ kind: 'wmts', href: 'https://h/wmts', layer: 'ortho' });
  assert.ok(wmts.ok);
  assert.equal(wmts.layer.source['tile_matrix_set'], 'WebMercatorQuad');
});

test('a document basemap is matched back to its picker entry', () => {
  assert.equal(matchBasemap(undefined), 'none');
  assert.equal(
    matchBasemap({ id: 'basemap', source: { type: 'maplibre-style', href: 'https://tiles.portolan-sdi.org/basemaps/styles/portolan-light.json' } }),
    'portolan-light',
  );
  assert.equal(matchBasemap({ id: 'basemap', source: { type: 'xyz', href: 'https://odd/{z}/{x}/{y}.png' } }), 'custom');
});
