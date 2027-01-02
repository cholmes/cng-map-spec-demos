// The spec's Unreleased changes: the `zoom_range` rename, `popup.trigger`'s
// removal (both read as legacy aliases, never written), `tooltip`/`highlight`,
// and the new optional fields a client must accept and round-trip untouched.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMapDocument, validateMapDocument } from '../src/validate.ts';
import { extentZoomRange, normalizeMapDocument } from '../src/normalize.ts';
import { buildRenderPlan } from '../src/render-plan.ts';
import { groupParentCycles } from '../src/groups.ts';
import { absolutizeMap, carriedFieldNotes, forkMap } from '../src/document.ts';
import { isWebMercatorQuadLike, ogcTilesTemplate } from '../src/ogc-tiles.ts';
import type { MapDocument } from '../src/types.ts';

const base = (): MapDocument => ({ map_version: '0.1.0', type: 'Map', title: 'A map' });

// --- extent.zoom_range -------------------------------------------------------

test('extent.zoom_range validates: [min, max], both inclusive, max >= min', () => {
  assert.equal(validateMapDocument({ ...base(), extent: { zoom_range: [4, 18] } }).valid, true);
  assert.equal(validateMapDocument({ ...base(), extent: { zoom_range: [18, 4] } }).valid, false);
  assert.equal(validateMapDocument({ ...base(), extent: { zoom_range: [4] } }).valid, false);
  assert.equal(validateMapDocument({ ...base(), extent: { zoom_range: 4 } }).valid, false);
  // Equal ends are legal — both inclusive.
  assert.equal(validateMapDocument({ ...base(), extent: { zoom_range: [7, 7] } }).valid, true);
});

test('the 0.1.0 extent.minzoom/maxzoom spelling is read as a legacy alias, with a warning', () => {
  const result = validateMapDocument({ ...base(), extent: { minzoom: 4, maxzoom: 18 } });
  assert.equal(result.valid, true);
  assert.match(result.warnings.map((w) => w.message).join(' '), /zoom_range/);

  const { doc } = parseMapDocument(JSON.stringify({ ...base(), extent: { minzoom: 4, maxzoom: 18 } }));
  assert.deepEqual(doc.extent?.zoom_range, [4, 18]);
  assert.equal(doc.extent?.minzoom, undefined);
  assert.equal(doc.extent?.maxzoom, undefined);
});

test('a lone legacy bound normalizes with the renderer default for the other end', () => {
  const doc = normalizeMapDocument({ ...base(), extent: { maxzoom: 15 } });
  assert.deepEqual(doc.extent?.zoom_range, [0, 15]);
});

test('zoom_range wins over a stale legacy spelling, which is dropped', () => {
  const doc = normalizeMapDocument({ ...base(), extent: { zoom_range: [2, 10], minzoom: 4, maxzoom: 18 } });
  assert.deepEqual(doc.extent?.zoom_range, [2, 10]);
  assert.equal('minzoom' in (doc.extent ?? {}), false);
});

test('the render plan reads zoom_range, and the legacy spelling as an alias', () => {
  const current = buildRenderPlan({ ...base(), extent: { zoom_range: [4, 18] } });
  assert.equal(current.minZoom, 4);
  assert.equal(current.maxZoom, 18);
  const legacy = buildRenderPlan({ ...base(), extent: { minzoom: 3, maxzoom: 12 } });
  assert.equal(legacy.minZoom, 3);
  assert.equal(legacy.maxZoom, 12);
});

test('extentZoomRange reads both spellings and prefers zoom_range', () => {
  assert.deepEqual(extentZoomRange({ zoom_range: [1, 9] }), { min: 1, max: 9 });
  assert.deepEqual(extentZoomRange({ minzoom: 2, maxzoom: 8 }), { min: 2, max: 8 });
  assert.deepEqual(extentZoomRange({ zoom_range: [1, 9], minzoom: 2 }), { min: 1, max: 9 });
  assert.deepEqual(extentZoomRange(undefined), {});
});

// --- popup.trigger → tooltip ------------------------------------------------

const layerWith = (extra: Record<string, unknown>): MapDocument => ({
  ...base(),
  layers: [{ id: 'a', source: { type: 'geojson', href: 'https://x/a.geojson' }, ...extra }],
});

test('trigger: "hover" reads as a tooltip (legacy alias) and the popup goes away', () => {
  const { doc } = parseMapDocument(JSON.stringify(layerWith({ popup: { attributes: ['name'], trigger: 'hover' } })));
  const layer = doc.layers?.[0];
  assert.deepEqual(layer?.tooltip, { attributes: ['name'] });
  assert.equal(layer?.popup, undefined);
});

test('trigger: "click" was the default: the field is dropped, the popup stays', () => {
  const { doc } = parseMapDocument(JSON.stringify(layerWith({ popup: { attributes: ['name'], trigger: 'click' } })));
  const layer = doc.layers?.[0];
  assert.deepEqual(layer?.popup, { attributes: ['name'] });
  assert.equal(layer?.tooltip, undefined);
});

test('trigger: "hover" never clobbers an authored tooltip', () => {
  const { doc } = parseMapDocument(
    JSON.stringify(layerWith({ popup: { attributes: ['a'], trigger: 'hover' }, tooltip: { attributes: ['b'] } })),
  );
  assert.deepEqual(doc.layers?.[0]?.tooltip, { attributes: ['b'] });
});

test('a lingering trigger warns but never rejects', () => {
  const result = validateMapDocument(layerWith({ popup: { attributes: ['name'], trigger: 'hover' } }));
  assert.equal(result.valid, true);
  assert.match(result.warnings.map((w) => w.message).join(' '), /trigger/);
});

test('tooltip validates with the Popup Object shape (attributes required)', () => {
  assert.equal(validateMapDocument(layerWith({ tooltip: { attributes: ['name'] } })).valid, true);
  assert.equal(validateMapDocument(layerWith({ tooltip: {} })).valid, false);
  assert.equal(validateMapDocument(layerWith({ tooltip: { attributes: [] } })).valid, false);
});

test('highlight must be a boolean; it is ignored (warned) on the basemap', () => {
  assert.equal(validateMapDocument(layerWith({ highlight: true })).valid, true);
  assert.equal(validateMapDocument(layerWith({ highlight: 'yes' })).valid, false);
  const onBasemap = validateMapDocument({
    ...base(),
    basemap: { id: 'b', source: { type: 'maplibre-style', href: 'https://x/style.json' }, highlight: true, tooltip: { attributes: ['name'] } },
  });
  assert.equal(onBasemap.valid, true);
  const paths = onBasemap.warnings.map((w) => w.path).join(' ');
  assert.match(paths, /highlight/);
  // tooltip is honoured on the basemap — no warning.
  assert.doesNotMatch(paths, /tooltip/);
});

// --- new optional fields are accepted ----------------------------------------

const everything = (): Record<string, unknown> => ({
  ...base(),
  style_spec: { dialect: 'maplibre', min_version: '8.0.0' },
  interaction: { scroll_zoom: false, keyboard: true },
  projection: { code: 'EPSG:28992', def: '+proj=sterea …' },
  extent: { zoom_range: [4, 18] },
  groups: [
    { id: 'outer', title: 'Outer' },
    { id: 'inner', title: 'Inner', parent: 'outer' },
  ],
  layers: [
    {
      id: 'a',
      group: 'inner',
      highlight: true,
      tooltip: { attributes: ['name'] },
      popup: { attributes: ['name', 'kind'] },
      source: {
        type: 'geoparquet',
        href: 'https://x/a.parquet',
        crs: 'EPSG:28992',
        size: 2847104,
        auth: { scheme: 'query-param', name: 'api_key' },
        alternates: [{ type: 'xyz', href: 'https://x/{z}/{x}/{y}.png', purpose: 'rendered' }],
      },
      legend: {
        title: 'Kind',
        field: 'kind',
        entries: [{ label: 'Cafés', symbol: { type: 'circle', color: '#c05621' }, values: ['cafe', 'coffee_shop'] }],
      },
    },
    { id: 'b', source: { type: 'local', name: 'rivers.shp', media_type: 'application/octet-stream', size: 1024 } },
  ],
});

test('every Unreleased field validates without error', () => {
  const result = validateMapDocument(everything());
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);
  // The working-document caveat for `local` is a warning, not a rejection.
  assert.match(result.warnings.map((w) => w.message).join(' '), /working document/);
});

test('new-field misuse is caught: interaction, projection, style_spec, auth, local, values, parent cycles', () => {
  assert.equal(validateMapDocument({ ...base(), interaction: 'yes' }).valid, false);
  assert.equal(validateMapDocument({ ...base(), interaction: { scroll_zoom: 'no' } }).valid, false);
  assert.equal(validateMapDocument({ ...base(), projection: { def: 'missing code' } }).valid, false);
  assert.equal(validateMapDocument({ ...base(), projection: 'EPSG:3857' }).valid, true);
  assert.equal(validateMapDocument({ ...base(), style_spec: {} }).valid, false);
  assert.equal(validateMapDocument(layerWith({ source: { type: 'geojson', href: 'https://x/a.geojson', auth: {} } })).valid, false);
  assert.equal(validateMapDocument(layerWith({ source: { type: 'local' } })).valid, false);
  assert.equal(
    validateMapDocument({
      ...base(),
      legend: { entries: [{ label: 'x', symbol: { type: 'fill', color: '#000' }, values: 'CA' }] },
    }).valid,
    false,
  );
  const cycle = validateMapDocument({
    ...base(),
    groups: [
      { id: 'a', parent: 'b' },
      { id: 'b', parent: 'a' },
    ],
  });
  // A cycle is invalid, but "a client that finds one SHOULD treat the groups in
  // it as top-level and report … rather than hang": the reader keeps the map.
  assert.equal(cycle.valid, true);
  assert.match(cycle.warnings.map((e) => e.message).join(' '), /cycle/);
});

// --- round-trip preservation --------------------------------------------------

test('saving, absolutizing and forking preserve every new field byte-for-byte', () => {
  const text = JSON.stringify(everything());
  const { doc } = parseMapDocument(text);

  const keep = (out: MapDocument, what: string): void => {
    assert.deepEqual(out['style_spec'], { dialect: 'maplibre', min_version: '8.0.0' }, `${what}: style_spec`);
    assert.deepEqual(out['interaction'], { scroll_zoom: false, keyboard: true }, `${what}: interaction`);
    assert.deepEqual(out['projection'], { code: 'EPSG:28992', def: '+proj=sterea …' }, `${what}: projection object`);
    assert.deepEqual(out.extent?.zoom_range, [4, 18], `${what}: zoom_range`);
    assert.equal(out.groups?.[1]?.parent, 'outer', `${what}: group.parent`);
    const a = out.layers?.[0];
    assert.equal(a?.highlight, true, `${what}: highlight`);
    assert.deepEqual(a?.tooltip, { attributes: ['name'] }, `${what}: tooltip`);
    assert.equal(a?.source.crs, 'EPSG:28992', `${what}: source.crs`);
    assert.deepEqual(a?.source.auth, { scheme: 'query-param', name: 'api_key' }, `${what}: source.auth`);
    assert.equal(a?.source.alternates?.[0]?.purpose, 'rendered', `${what}: alternates purpose`);
    assert.deepEqual(a?.legend?.entries[0]?.values, ['cafe', 'coffee_shop'], `${what}: legend values`);
    const b = out.layers?.[1];
    assert.deepEqual(b?.source, { type: 'local', name: 'rivers.shp', media_type: 'application/octet-stream', size: 1024 }, `${what}: local source`);
  };

  keep(doc, 'parse');
  keep(absolutizeMap(doc, 'https://maps.example.com/a.map.json'), 'absolutize');
  keep(forkMap(doc, { retrievedFrom: 'https://maps.example.com/a.map.json', now: () => new Date('2026-12-30T00:00:00Z') }), 'fork');
  // A re-serialize of the parsed document — what Save writes — changes nothing.
  keep(JSON.parse(JSON.stringify(doc)) as MapDocument, 'serialize');
});

test('normalization never writes the legacy spellings back', () => {
  const legacy = {
    ...base(),
    extent: { minzoom: 2, maxzoom: 9 },
    layers: [{ id: 'a', source: { type: 'geojson', href: 'https://x/a.geojson' }, popup: { attributes: ['name'], trigger: 'hover' } }],
  };
  const { doc } = parseMapDocument(JSON.stringify(legacy));
  const text = JSON.stringify(forkMap(doc, { retrievedFrom: 'https://x/m.map.json' }));
  assert.doesNotMatch(text, /minzoom|maxzoom|trigger/);
  assert.match(text, /zoom_range/);
  assert.match(text, /tooltip/);
});

test('102100 is read as EPSG:3857, in every spelling and on source.crs', () => {
  // "`102100` MUST be read as `EPSG:3857`. It is Esri's code for Web Mercator
  // and appears throughout ArcGIS Web Map JSON; a converter that passes it
  // through unaliased produces a document no other client resolves."
  for (const spelling of ['102100', 'EPSG:102100', 'epsg:102100', 'ESRI:102100']) {
    assert.equal(normalizeMapDocument({ ...base(), projection: spelling }).projection, 'EPSG:3857');
    const object = normalizeMapDocument({ ...base(), projection: { code: spelling, def: '+proj=merc' } });
    assert.deepEqual(object.projection, { code: 'EPSG:3857', def: '+proj=merc' });
  }
  const layered = normalizeMapDocument({
    ...base(),
    basemap: { id: 'b', source: { type: 'xyz', href: 'https://x/{z}/{x}/{y}.png', crs: '102100' } },
    layers: [
      {
        id: 'a',
        source: {
          type: 'geoparquet',
          href: 'https://x/a.parquet',
          crs: 'EPSG:102100',
          alternates: [{ type: 'flatgeobuf', href: 'https://x/a.fgb', crs: '102100' }],
        },
      },
    ],
  });
  assert.equal(layered.basemap?.source.crs, 'EPSG:3857');
  assert.equal(layered.layers?.[0]?.source.crs, 'EPSG:3857');
  assert.equal(layered.layers?.[0]?.source.alternates?.[0]?.crs, 'EPSG:3857');
  // A projection the client cannot draw is passed through untouched.
  assert.equal(normalizeMapDocument({ ...base(), projection: 'EPSG:28992' }).projection, 'EPSG:28992');
});

test('groupParentCycles names only the groups caught in the cycle', () => {
  assert.deepEqual(groupParentCycles([{ id: 'a', parent: 'b' }, { id: 'b', parent: 'a' }]), ['a', 'b']);
  // A group pointing INTO a cycle is not itself reachable from itself.
  assert.deepEqual(groupParentCycles([{ id: 'c', parent: 'a' }, { id: 'a', parent: 'b' }, { id: 'b', parent: 'a' }]), ['a', 'b']);
  assert.deepEqual(groupParentCycles([{ id: 'a', parent: 'a' }]), ['a']);
  assert.deepEqual(groupParentCycles([{ id: 'a' }, { id: 'b', parent: 'a' }]), []);
  assert.deepEqual(groupParentCycles(undefined), []);
});

// --- ogc-tiles: the templated `item` link ------------------------------------

test('ogcTilesTemplate reads the first TEMPLATED item link, by relation', () => {
  const tileset = {
    links: [
      { rel: 'self', href: 'https://x/tiles/WebMercatorQuad' },
      // An `item` link that is a plain URL (a link to one tile) is not the template.
      { rel: 'item', href: 'https://x/tiles/WebMercatorQuad/0/0/0' },
      { rel: 'item', href: 'https://x/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}?f=mvt' },
    ],
  };
  assert.equal(ogcTilesTemplate(tileset), 'https://x/tiles/WebMercatorQuad/{z}/{y}/{x}?f=mvt');
});

test('ogcTilesTemplate accepts the XYZ spelling and never guesses from href', () => {
  assert.equal(
    ogcTilesTemplate({ links: [{ rel: 'item', href: 'https://x/t/{z}/{x}/{y}.pbf' }] }),
    'https://x/t/{z}/{x}/{y}.pbf',
  );
  // No templated item link: null, not a path invented from the tileset URL.
  assert.equal(ogcTilesTemplate({ links: [{ rel: 'item', href: 'https://x/t/0/0/0.pbf' }] }), null);
  assert.equal(ogcTilesTemplate({}), null);
});

test('isWebMercatorQuadLike gates the {z}/{y}/{x} rewrite', () => {
  // The default, the name, and the registry URI all pass.
  assert.equal(isWebMercatorQuadLike(undefined), true);
  assert.equal(isWebMercatorQuadLike('WebMercatorQuad'), true);
  assert.equal(isWebMercatorQuadLike('http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad'), true);
  assert.equal(isWebMercatorQuadLike('GoogleMapsCompatible'), true);
  // Any other matrix set: skip, naming the set, "rather than drawing tiles in
  // the wrong places".
  assert.equal(isWebMercatorQuadLike('EuropeanETRS89_LAEAQuad'), false);
  assert.equal(isWebMercatorQuadLike('WorldCRS84Quad'), false);
});

// --- exporter conformance: carried fields ------------------------------------

test('carriedFieldNotes surfaces what this client round-trips without showing', () => {
  const doc: MapDocument = {
    ...base(),
    style_spec: { dialect: 'maplibre' },
    extensions: ['https://example.com/ext/schema.json'],
    'cnm:annotations': { features: [] },
    layers: [
      { id: 'a', source: { type: 'geojson', data: {} }, description: 'never shown' },
      { id: 'b', source: { type: 'geojson', data: {} }, description: 'never shown either' },
    ],
    links: [
      { href: 'https://x/map.json', rel: 'self' },
      { href: 'https://x/parent.map.json', rel: 'derived_from' },
      { href: 'https://x/license.html', rel: 'license' },
    ],
  };
  const notes = carriedFieldNotes(doc);
  // One note per CLASS of field, counting occurrences, per the spec's example.
  assert.equal(notes.filter((n) => n.includes('`description` on 2 layers')).length, 1);
  assert.ok(notes.some((n) => n.includes('`style_spec`')));
  // `extensions` is managed by declareExtensions() now, so it is represented, not carried.
  assert.equal(notes.some((n) => n.includes('`extensions`')), false);
  assert.ok(notes.some((n) => n.includes('`cnm:annotations`')));
  assert.ok(notes.some((n) => n.includes('1 `license` link')));
  // Represented fields and link relations get no note.
  assert.equal(notes.some((n) => n.includes('`title`') || n.includes('`self`') || n.includes('`derived_from`')), false);
});

test('a document this client fully represents carries nothing', () => {
  const doc: MapDocument = {
    ...base(),
    description: 'Edited in the metadata dialog',
    layers: [{ id: 'a', source: { type: 'geojson', data: {} }, popup: { attributes: ['name'] }, legend: { entries: [] } }],
    links: [{ href: 'https://x/map.json', rel: 'self' }],
  };
  assert.deepEqual(carriedFieldNotes(doc), []);
});

test('the maplibre map-level fields are honoured, not carried; paint-overrides on a layer still is', () => {
  const doc: MapDocument = {
    ...base(),
    'maplibre:terrain': { source: { type: 'raster-dem', tiles: ['https://x/{z}/{x}/{y}.webp'] }, exaggeration: 1.3 },
    'maplibre:sky': { 'sky-color': '#0a1a3c' },
    'maplibre:light': { anchor: 'map' },
    'maplibre:projection': { type: 'globe' },
    'maplibre:transition': { duration: 300 },
    layers: [{ id: 'a', source: { type: 'xyz', href: 'https://x/{z}/{x}/{y}.png' }, 'maplibre:paint-overrides': { 'raster-resampling': 'nearest' } }],
  };
  const notes = carriedFieldNotes(doc);
  assert.equal(notes.some((n) => n.includes('maplibre:terrain') || n.includes('maplibre:sky') || n.includes('maplibre:light') || n.includes('maplibre:projection') || n.includes('maplibre:transition')), false);
  assert.ok(notes.some((n) => n.includes('`maplibre:paint-overrides` on 1 layer')));
});
