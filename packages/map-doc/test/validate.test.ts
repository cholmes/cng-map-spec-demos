import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseMapDocument, styleApplies, validateMapDocument } from '../src/validate.ts';
import type { MapDocument } from '../src/types.ts';

const SPEC_REPO = '/Users/cholmes/repos/cng-map-spec';

const base = (): MapDocument => ({ map_version: '0.1.0', type: 'Map', title: 'A map' });

test('the spec\'s own documents validate', () => {
  // samples/ holds the all-real renderable maps, examples/ the teaching docs.
  for (const name of ['samples/simple.map.json', 'examples/remix.map.json']) {
    const { doc, warnings } = parseMapDocument(readFileSync(`${SPEC_REPO}/${name}`, 'utf8'));
    assert.equal(doc.type, 'Map');
    // The examples are allowed warnings; they must not error.
    assert.ok(Array.isArray(warnings));
  }
});

test('a blank canvas with no layers and no basemap is valid', () => {
  assert.equal(validateMapDocument(base()).valid, true);
  assert.equal(validateMapDocument({ ...base(), layers: [] }).valid, true);
});

test('map_version, type and title are required', () => {
  assert.equal(validateMapDocument({ type: 'Map', title: 'x' }).valid, false);
  assert.equal(validateMapDocument({ map_version: '0.1.0', type: 'Collection', title: 'x' }).valid, false);
  assert.equal(validateMapDocument({ map_version: '0.1.0', type: 'Map', title: '' }).valid, false);
});

test('a 0.2.x document is opened with a warning, not rejected', () => {
  const result = validateMapDocument({ ...base(), map_version: '0.2.3' });
  assert.equal(result.valid, true);
  assert.match(result.warnings.map((w) => w.message).join(' '), /0\.1\.x/);
});

test('an unknown source field warns but does not reject', () => {
  const result = validateMapDocument({
    ...base(),
    layers: [{ id: 'a', source: { type: 'geoparquet', href: 'https://x/a.parquet', 'file:size': 12 } }],
  });
  assert.equal(result.valid, true);
  assert.match(result.warnings.map((w) => w.path).join(' '), /file:size/);
});

test('layer ids must be unique, including against the basemap', () => {
  const dup = validateMapDocument({
    ...base(),
    basemap: { id: 'base', source: { type: 'maplibre-style', href: 'https://x/style.json' } },
    layers: [{ id: 'base', source: { type: 'geojson', href: 'https://x/a.geojson' } }],
  });
  assert.equal(dup.valid, false);
  assert.match(dup.errors[0]?.message ?? '', /unique among all layers/);
});

test('a Layer maxzoom must be greater than its minzoom (exclusive)', () => {
  const same = validateMapDocument({
    ...base(),
    layers: [{ id: 'a', minzoom: 8, maxzoom: 8, source: { type: 'geojson', href: 'https://x/a.geojson' } }],
  });
  assert.equal(same.valid, false);
  // extent.maxzoom, by contrast, is inclusive and may equal minzoom.
  assert.equal(validateMapDocument({ ...base(), extent: { minzoom: 8, maxzoom: 8 } }).valid, true);
  assert.equal(validateMapDocument({ ...base(), extent: { minzoom: 9, maxzoom: 8 } }).valid, false);
});

test('style is refused where the source delivers rendered imagery', () => {
  const inline = [{ id: 'x', type: 'fill' }];
  for (const source of [
    { type: 'cog', href: 'https://x/a.tif' },
    { type: 'wms', href: 'https://x/wms', layers: ['a'] },
    { type: 'maplibre-style', href: 'https://x/s.json' },
    { type: 'pmtiles', href: 'https://x/a.pmtiles', data_type: 'raster' },
    // An xyz source defaults to raster, which the published JSON Schema does
    // not encode; the prose does.
    { type: 'xyz', href: 'https://x/{z}/{x}/{y}.png' },
  ]) {
    const result = validateMapDocument({ ...base(), layers: [{ id: 'a', source, style: { layers: inline } }] });
    assert.equal(result.valid, false, `expected ${source.type} to refuse a style`);
  }
  assert.equal(
    validateMapDocument({ ...base(), layers: [{ id: 'a', source: { type: 'xyz', href: 'https://x/{z}/{x}/{y}.mvt', format: 'mvt' }, style: { layers: inline } }] }).valid,
    true,
  );
});

test('styleApplies follows data_type and format', () => {
  assert.equal(styleApplies({ type: 'pmtiles', href: 'a', data_type: 'vector' }), true);
  assert.equal(styleApplies({ type: 'pmtiles', href: 'a', data_type: 'raster' }), false);
  // Unannotated: RECOMMENDED only, so it cannot be refused.
  assert.equal(styleApplies({ type: 'pmtiles', href: 'a' }), true);
  assert.equal(styleApplies({ type: 'ogc-tiles', href: 'a', data_type: 'vector' }), true);
  assert.equal(styleApplies({ type: 'flatgeobuf', href: 'a' }), true);
  assert.equal(styleApplies({ type: 'cog', href: 'a' }), false);
});

test('a style needs href or a non-empty layers array', () => {
  const src = { type: 'geojson', href: 'https://x/a.geojson' };
  assert.equal(validateMapDocument({ ...base(), layers: [{ id: 'a', source: src, style: {} }] }).valid, false);
  assert.equal(validateMapDocument({ ...base(), layers: [{ id: 'a', source: src, style: { layers: [] } }] }).valid, false);
  // Both together is legal: that is the patch form.
  assert.equal(
    validateMapDocument({ ...base(), layers: [{ id: 'a', source: src, style: { href: 'https://x/s.json', layers: [{ id: 'z' }] } }] }).valid,
    true,
  );
});

test('an inline style layer without an id is an error (the patch rule needs it)', () => {
  const result = validateMapDocument({
    ...base(),
    layers: [{ id: 'a', source: { type: 'geojson', href: 'https://x/a.geojson' }, style: { layers: [{ type: 'fill' }] } }],
  });
  assert.equal(result.valid, false);
});

test('a group reference that matches nothing is a warning, not an error', () => {
  const result = validateMapDocument({
    ...base(),
    layers: [{ id: 'a', group: 'nope', source: { type: 'geojson', href: 'https://x/a.geojson' } }],
  });
  assert.equal(result.valid, true);
  assert.match(result.warnings.map((w) => w.message).join(' '), /treated as ungrouped/);
});

test('wms requires layers and wmts requires layer', () => {
  assert.equal(validateMapDocument({ ...base(), layers: [{ id: 'a', source: { type: 'wms', href: 'https://x' } }] }).valid, false);
  assert.equal(validateMapDocument({ ...base(), layers: [{ id: 'a', source: { type: 'wmts', href: 'https://x' } }] }).valid, false);
  assert.equal(validateMapDocument({ ...base(), layers: [{ id: 'a', source: { type: 'wmts', href: 'https://x', layer: 'l' } }] }).valid, true);
});

test('a gradient legend must label all stops or none', () => {
  const legend = (stops: unknown[]) => ({ ...base(), legend: { entries: [{ label: 'a', symbol: { type: 'gradient', stops } }] } });
  assert.equal(validateMapDocument(legend([{ color: '#000', value: 0 }, { color: '#fff', value: 1 }])).valid, true);
  assert.equal(validateMapDocument(legend([{ color: '#000' }, { color: '#fff' }])).valid, true);
  assert.equal(validateMapDocument(legend([{ color: '#000', value: 0 }, { color: '#fff' }])).valid, false);
  assert.equal(validateMapDocument(legend([{ color: '#000', value: 0 }])).valid, false);
});

test('parseMapDocument throws with the failing paths', () => {
  assert.throws(() => parseMapDocument('{'), /not JSON/);
  assert.throws(() => parseMapDocument('{"type":"Map"}'), /map_version/);
});

// --- the Unreleased conformance pass ----------------------------------------

test('every spec sample parses, not just the ones a client happened to try', () => {
  // The bundled gallery used to hold pre-parsed copies of these, so a sample
  // the validator refused still opened in the app. They go through the same
  // door now, and so does the whole corpus here.
  const dir = `${SPEC_REPO}/samples`;
  const names = readdirSync(dir).filter((n) => n.endsWith('.map.json'));
  assert.ok(names.length >= 15, 'the spec sample corpus should be here');
  for (const name of names) {
    const { doc } = parseMapDocument(readFileSync(`${dir}/${name}`, 'utf8'));
    assert.equal(doc.type, 'Map', name);
  }
});

test('a view is bbox, OR center and zoom', () => {
  // "Either `bbox`, or `center` AND `zoom`." The two samples that carry only a
  // box used to fail here, which is how the app came to bypass the validator.
  assert.equal(validateMapDocument({ ...base(), view: { bbox: [-125, 24, -66, 50] } }).valid, true);
  assert.equal(validateMapDocument({ ...base(), view: { bbox: [-125, 24, -66, 50], bearing: 30, pitch: 45 } }).valid, true);
  assert.equal(validateMapDocument({ ...base(), view: { center: [0, 0], zoom: 3 } }).valid, true);
  // `bbox` wins when both are present, but a malformed `center` is still wrong.
  assert.equal(validateMapDocument({ ...base(), view: { bbox: [-125, 24, -66, 50], center: [0], zoom: 3 } }).valid, false);
  assert.equal(validateMapDocument({ ...base(), view: { center: [0, 0] } }).valid, false);
  assert.equal(validateMapDocument({ ...base(), view: { zoom: 3 } }).valid, false);
  assert.equal(validateMapDocument({ ...base(), view: {} }).valid, false);
  assert.equal(validateMapDocument({ ...base(), view: { bbox: [-125, 24, -66] } }).valid, false);
  assert.equal(validateMapDocument({ ...base(), view: { bbox: 'everywhere' } }).valid, false);
});

test('an unsupported source type is a warning: the layer is skipped, never the document', () => {
  // "A client that does not support a source type SHOULD skip the layer and
  // inform the user, and MUST NOT fail the whole map."
  const result = validateMapDocument({
    ...base(),
    layers: [{ id: 'zarr', source: { type: 'zarr', href: 'https://x/a.zarr' } }],
  });
  assert.equal(result.valid, true);
  assert.match(result.warnings.map((w) => w.message).join(' '), /not a source type map_version 0\.1\.0 defines/);
});

test('an unknown source type with a style is still not an error', () => {
  const result = validateMapDocument({
    ...base(),
    layers: [{ id: 'zarr', source: { type: 'zarr', href: 'https://x/a.zarr' }, style: { layers: [{ id: 'a', type: 'fill' }] } }],
  });
  assert.equal(result.valid, true);
});

test('wmts template and format are spec fields, not unknowns', () => {
  const result = validateMapDocument({
    ...base(),
    layers: [
      {
        id: 'gibs',
        source: {
          type: 'wmts',
          href: 'https://gibs.example.com/WMTSCapabilities.xml',
          layer: 'TrueColor',
          format: 'image/jpeg',
          template: 'https://gibs.example.com/TrueColor/{TileMatrix}/{TileRow}/{TileCol}.jpg',
        },
      },
    ],
  });
  assert.equal(result.valid, true);
  assert.equal(result.warnings.filter((w) => /not a field of a wmts source/.test(w.message)).length, 0);
});
