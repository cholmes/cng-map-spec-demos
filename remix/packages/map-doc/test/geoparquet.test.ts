import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeRowGeometry, featuresFromParquetRows, wkbToGeoJson } from '../src/index.ts';

/** Little-endian ISO WKB for a 2D LineString. */
function wkbLineString(coords: [number, number][]): Uint8Array {
  const bytes = new Uint8Array(1 + 4 + 4 + coords.length * 16);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, 1);
  view.setUint32(1, 2, true);
  view.setUint32(5, coords.length, true);
  coords.forEach(([x, y], i) => {
    view.setFloat64(9 + i * 16, x, true);
    view.setFloat64(17 + i * 16, y, true);
  });
  return bytes;
}

test('featuresFromParquetRows decodes WKB bytes and strips the geometry column from properties', () => {
  const rows = [
    { name: 'a', rate: 2n, geometry: wkbLineString([[1, 2], [3, 4]]) },
    { name: 'b', rate: 5n, geometry: wkbLineString([[5, 6], [7, 8]]) },
  ];
  const { features, unreadable, geometryColumn } = featuresFromParquetRows(rows);
  assert.equal(geometryColumn, 'geometry');
  assert.equal(unreadable, 0);
  assert.equal(features.length, 2);
  assert.deepEqual(features[0]?.['geometry'], { type: 'LineString', coordinates: [[1, 2], [3, 4]] });
  // BigInt properties become numbers, and the geometry column is gone.
  assert.deepEqual(features[0]?.['properties'], { name: 'a', rate: 2 });
});

test('featuresFromParquetRows takes a geometry the reader already decoded to GeoJSON', () => {
  // hyparquet reads the file's `geo` metadata and hands WKB columns back as
  // GeoJSON geometry objects. This is the ring-of-fire faults parquet: the old
  // decoder saw "not binary", counted all 13,696 rows unreadable, and reported
  // the layer loaded with 0 features.
  const rows = [
    { slip_type: 'Reverse', geometry: { type: 'LineString', coordinates: [[-177.072, -65.607], [-175.729, -65.183]] } },
    { slip_type: 'Normal', geometry: { type: 'LineString', coordinates: [[10, 20], [11, 21]] } },
  ];
  const { features, unreadable } = featuresFromParquetRows(rows);
  assert.equal(unreadable, 0);
  assert.equal(features.length, 2);
  assert.deepEqual(features[1]?.['geometry'], rows[1]?.['geometry']);
  assert.deepEqual(features[0]?.['properties'], { slip_type: 'Reverse' });
});

test('featuresFromParquetRows parses a GeoJSON string geometry', () => {
  const rows = [{ geometry: '{"type":"Point","coordinates":[1,2]}' }];
  const { features } = featuresFromParquetRows(rows);
  assert.deepEqual(features[0]?.['geometry'], { type: 'Point', coordinates: [1, 2] });
});

test('featuresFromParquetRows throws when NO row yields a geometry — a failed delivery, not an empty one', () => {
  const rows = [{ name: 'a', geometry: 42 }, { name: 'b', geometry: null }];
  assert.throws(() => featuresFromParquetRows(rows), /none of the file's 2 rows carry geometry/);
});

test('featuresFromParquetRows throws when there is no geometry column at all', () => {
  assert.throws(() => featuresFromParquetRows([{ name: 'a', rate: 1 }]), /no geometry column found \(columns: name, rate\)/);
});

test('featuresFromParquetRows keeps going past a bad row and counts it', () => {
  const rows = [
    { geometry: wkbLineString([[1, 2], [3, 4]]) },
    { geometry: 42 },
  ];
  const { features, unreadable } = featuresFromParquetRows(rows);
  assert.equal(features.length, 1);
  assert.equal(unreadable, 1);
});

test('featuresFromParquetRows returns empty for a file with no rows — genuinely empty stays a success', () => {
  assert.deepEqual(featuresFromParquetRows([]), { features: [], unreadable: 0, geometryColumn: '' });
});

test('featuresFromParquetRows finds a decoded-geometry column under a non-standard name', () => {
  const rows = [{ name: 'a', shape: { type: 'Point', coordinates: [1, 2] } }];
  const { features, geometryColumn } = featuresFromParquetRows(rows);
  assert.equal(geometryColumn, 'shape');
  assert.deepEqual(features[0]?.['geometry'], { type: 'Point', coordinates: [1, 2] });
});

test('decodeRowGeometry and wkbToGeoJson agree on bytes', () => {
  const bytes = wkbLineString([[0, 0], [1, 1]]);
  assert.deepEqual(decodeRowGeometry(bytes), wkbToGeoJson(bytes));
});
