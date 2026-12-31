import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  absolutizeMap,
  documentBase,
  effectiveBBox,
  forkMap,
  lineage,
  linksRel,
  mapToStacItem,
  refreshUses,
  unresolvedReferences,
  usesLinks,
} from '../src/document.ts';
import { localWarning, withoutLocalLayers } from '../src/local.ts';
import type { MapDocument } from '../src/types.ts';

const SELF = 'https://maps.example.com/a/flood.map.json';

const doc = (): MapDocument => ({
  map_version: '0.1.0',
  type: 'Map',
  id: 'flood',
  title: 'Flood',
  layers: [
    {
      id: 'extent',
      source: { type: 'cog', href: './2026-08-15/extent.tif' },
      provenance: { href: '../catalog/flood/items/2026-08-15', type: 'application/geo+json', asset: 'extent' },
      bbox: [9, 47.7, 10.5, 48.7],
    },
    {
      id: 'fields',
      source: { type: 'geoparquet', href: 'https://data.example.com/fields.parquet' },
      style: { href: './styles/outline.json' },
      provenance: { href: '../catalog/fields', type: 'application/json' },
      bbox: [9.2, 47.9, 10.1, 48.4],
    },
  ],
  links: [
    { href: SELF, rel: 'self', type: 'application/json' },
    { href: './thumb.png', rel: 'thumbnail', type: 'image/png' },
  ],
});

test('the base is the self link, else the retrieval URL', () => {
  assert.equal(documentBase(doc()), SELF);
  const { links: _links, ...noSelf } = doc();
  assert.equal(documentBase(noSelf as MapDocument, 'https://other/x.map.json'), 'https://other/x.map.json');
  assert.equal(documentBase(noSelf as MapDocument), undefined);
});

test('absolutize resolves every reference kind against the base', () => {
  const out = absolutizeMap(doc());
  assert.equal(out.layers?.[0]?.source.href, 'https://maps.example.com/a/2026-08-15/extent.tif');
  assert.equal(out.layers?.[0]?.provenance?.href, 'https://maps.example.com/catalog/flood/items/2026-08-15');
  assert.equal(out.layers?.[1]?.style?.href, 'https://maps.example.com/a/styles/outline.json');
  assert.equal(linksRel(out, 'thumbnail')[0]?.href, 'https://maps.example.com/a/thumb.png');
  assert.deepEqual(unresolvedReferences(out), []);
  // The original is untouched.
  assert.equal(doc().layers?.[0]?.source.href, './2026-08-15/extent.tif');
});

test('absolutize keeps braces in a tile template', () => {
  const out = absolutizeMap({
    map_version: '0.1.0',
    type: 'Map',
    title: 'x',
    layers: [{ id: 'a', source: { type: 'xyz', href: './tiles/{z}/{x}/{y}.png', format: 'png' } }],
    links: [{ href: 'https://h/maps/x.map.json', rel: 'self' }],
  });
  assert.equal(out.layers?.[0]?.source.href, 'https://h/maps/tiles/{z}/{x}/{y}.png');
});

test('a document with no base keeps relative references, and says which', () => {
  const { links: _links, ...noSelf } = doc();
  const out = absolutizeMap(noSelf as MapDocument);
  assert.deepEqual(unresolvedReferences(out).sort(), [
    'layers[0].provenance.href: ../catalog/flood/items/2026-08-15',
    'layers[0].source.href: ./2026-08-15/extent.tif',
    'layers[1].provenance.href: ../catalog/fields',
    'layers[1].style.href: ./styles/outline.json',
  ]);
});

test('fork absolutizes, drops self, and records derived_from', () => {
  const now = () => new Date('2027-01-02T03:04:05Z');
  const forked = forkMap(doc(), { title: 'My remix', id: 'my-remix', now });
  assert.equal(forked.title, 'My remix');
  assert.equal(forked.id, 'my-remix');
  assert.equal(forked.created, '2027-01-02T03:04:05.000Z');
  assert.equal(forked.updated, '2027-01-02T03:04:05.000Z');
  assert.equal(linksRel(forked, 'self').length, 0);
  const derived = linksRel(forked, 'derived_from');
  assert.equal(derived.length, 1);
  assert.equal(derived[0]?.href, SELF);
  assert.equal(derived[0]?.type, 'application/json');
  assert.equal(derived[0]?.title, 'Flood');
  // Absolutized on the way out.
  assert.equal(forked.layers?.[0]?.source.href, 'https://maps.example.com/a/2026-08-15/extent.tif');
  assert.deepEqual(unresolvedReferences(forked), []);
});

test('forking twice chains derived_from to the immediate parent only', () => {
  const first = forkMap(doc());
  first.links = [...(first.links ?? []), { href: 'https://maps.example.com/a/remix1.map.json', rel: 'self', type: 'application/json' }];
  const second = forkMap(first);
  const derived = linksRel(second, 'derived_from');
  assert.equal(derived.length, 1);
  assert.equal(derived[0]?.href, 'https://maps.example.com/a/remix1.map.json');
});

test('forking a map with no self and no retrieval URL keeps the ancestors it knew', () => {
  const orphan: MapDocument = {
    map_version: '0.1.0',
    type: 'Map',
    title: 'Orphan',
    links: [{ href: 'https://maps.example.com/grandparent.map.json', rel: 'derived_from', type: 'application/json' }],
  };
  const forked = forkMap(orphan);
  assert.deepEqual(
    linksRel(forked, 'derived_from').map((l) => l.href),
    ['https://maps.example.com/grandparent.map.json'],
  );
});

test('uses links are one per distinct provenance href, with a type', () => {
  const forked = forkMap(doc());
  const uses = linksRel(forked, 'uses');
  assert.deepEqual(uses.map((l) => l.href).sort(), [
    'https://maps.example.com/catalog/fields',
    'https://maps.example.com/catalog/flood/items/2026-08-15',
  ]);
  assert.ok(uses.every((l) => typeof l.type === 'string'));
});

test('refreshUses rewrites the set after a layer is removed', () => {
  const forked = forkMap(doc());
  forked.layers = forked.layers?.slice(0, 1);
  const after = refreshUses(forked);
  assert.deepEqual(linksRel(after, 'uses').map((l) => l.href), ['https://maps.example.com/catalog/flood/items/2026-08-15']);
});

test('two layers from one collection make one uses link', () => {
  const shared: MapDocument = {
    map_version: '0.1.0',
    type: 'Map',
    title: 'x',
    layers: [
      { id: 'a', source: { type: 'geojson', href: 'https://x/a.geojson' }, provenance: { href: 'https://c/coll' } },
      { id: 'b', source: { type: 'geojson', href: 'https://x/b.geojson' }, provenance: { href: 'https://c/coll' } },
    ],
  };
  assert.equal(usesLinks(shared).length, 1);
});

test('lineage lists derived_from then uses', () => {
  const entries = lineage(forkMap(doc()));
  assert.equal(entries[0]?.rel, 'derived_from');
  assert.ok(entries.slice(1).every((e) => e.rel === 'uses'));
});

test('effectiveBBox prefers extent.bbox, else the union of layer bboxes', () => {
  assert.deepEqual(effectiveBBox(doc()), [9, 47.7, 10.5, 48.7]);
  const withExtent = { ...doc(), extent: { bbox: [0, 0, 1, 1] } };
  assert.deepEqual(effectiveBBox(withExtent), [0, 0, 1, 1]);
  assert.equal(effectiveBBox({ map_version: '0.1.0', type: 'Map', title: 'x' }), undefined);
});

test('effectiveBBox flattens a 6-element bbox', () => {
  const d: MapDocument = { map_version: '0.1.0', type: 'Map', title: 'x', extent: { bbox: [1, 2, 10, 3, 4, 20] } };
  assert.deepEqual(effectiveBBox(d), [1, 2, 3, 4]);
});

test('mapToStacItem follows the maps-catalog best practice', () => {
  const forked = forkMap(doc(), { id: 'flood-remix', title: 'Flood remix', now: () => new Date('2027-01-02T00:00:00Z') });
  const item = mapToStacItem(forked, {
    mapHref: 'https://maps.example.com/flood-remix.map.json',
    selfHref: 'https://maps.example.com/catalog/flood-remix.json',
    collection: 'community-maps',
    collectionHref: 'https://maps.example.com/catalog/collection.json',
  }) as Record<string, any>;

  assert.equal(item['stac_version'], '1.1.0');
  assert.equal(item['type'], 'Feature');
  assert.equal(item['id'], 'flood-remix');
  assert.equal(item['collection'], 'community-maps');
  assert.deepEqual(item['bbox'], [9, 47.7, 10.5, 48.7]);
  assert.equal(item['geometry'].type, 'Polygon');
  assert.equal(item['geometry'].coordinates[0].length, 5);
  assert.deepEqual(item['assets'].map.roles, ['map', 'data']);
  assert.equal(item['assets'].map.type, 'application/json');
  assert.equal(item['properties'].datetime, '2027-01-02T00:00:00.000Z');
  // Lineage is mirrored, with types, so a crawler sees it without the map.
  const rels = (item['links'] as { rel: string; type?: string }[]).filter((l) => l.rel === 'derived_from' || l.rel === 'uses');
  assert.equal(rels.length, 3);
  assert.ok(rels.every((l) => typeof l.type === 'string'));
});

test('a map with no bbox gets a null geometry Item', () => {
  const item = mapToStacItem({ map_version: '0.1.0', type: 'Map', title: 'x' }, { mapHref: 'https://m/x.map.json' }) as Record<string, unknown>;
  assert.equal(item['geometry'], null);
  assert.equal('bbox' in item, false);
});

test('local layers are flagged, warned about, and dropped on export', () => {
  const withLocal: MapDocument = {
    map_version: '0.1.0',
    type: 'Map',
    title: 'x',
    layers: [
      { id: 'drop1', title: 'counties.fgb', source: { type: 'flatgeobuf', href: 'local:drop1', local: true } },
      { id: 'drop2', title: 'points', source: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, local: true } },
      { id: 'remote', source: { type: 'geojson', href: 'https://x/a.geojson' } },
    ],
  };
  const warning = localWarning(withLocal.layers ?? []);
  assert.match(warning ?? '', /counties\.fgb/);
  assert.match(warning ?? '', /embedded in the document/);
  const exported = withoutLocalLayers(withLocal);
  assert.deepEqual(exported.layers?.map((l) => l.id), ['drop2', 'remote']);
  assert.equal(localWarning([]), null);
});

test('forking a fork does not stack another (remix) on the title', () => {
  const doc: MapDocument = { map_version: '0.1.0', type: 'Map', title: 'Rome', layers: [] };
  const once = forkMap(doc);
  assert.equal(once.title, 'Rome (remix)');
  assert.equal(forkMap(once).title, 'Rome (remix)');
  assert.equal(forkMap({ ...doc, title: 'Rome (Remix) ' }).title, 'Rome (Remix) ');
});

test('a fork does not carry the parent\'s thumbnail', () => {
  // "A fork inherits `thumbnail` from its parent, so until it is saved its card
  // shows a picture of a map that no longer exists — including layers the
  // forker removed. … MUST NOT carry it over as the fork's own."
  const parent = { ...doc(), thumbnail: 'https://maps.example.com/flood.thumbnail.webp' };
  const forked = forkMap(parent);
  assert.equal(forked.thumbnail, undefined);
  assert.equal('thumbnail' in forked, false);
  // A data URI is no different: it is still the parent's picture.
  const inline = forkMap({ ...doc(), thumbnail: 'data:image/webp;base64,AAAA' });
  assert.equal(inline.thumbnail, undefined);
  // And the original is untouched.
  assert.equal(parent.thumbnail, 'https://maps.example.com/flood.thumbnail.webp');
});
