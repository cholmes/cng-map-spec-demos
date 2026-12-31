import assert from 'node:assert/strict';
import test from 'node:test';
import { COLORMAP_NAMES, colormapTable } from '../src/index.ts';

const rgba = (table: Uint8Array, i: number): number[] => [...table.slice(i * 4, i * 4 + 4)];

test('every carried ramp decodes to 256 opaque RGBA entries', () => {
  for (const name of COLORMAP_NAMES) {
    const table = colormapTable(name);
    assert.ok(table, name);
    assert.equal(table.length, 1024, name);
    for (let i = 0; i < 256; i++) assert.equal(table[i * 4 + 3], 255, `${name}[${i}].a`);
  }
});

test('viridis and magma match the published tables at the ends and the middle', () => {
  const viridis = colormapTable('viridis') as Uint8Array;
  assert.deepEqual(rgba(viridis, 0), [68, 1, 84, 255]);
  assert.deepEqual(rgba(viridis, 128), [33, 145, 140, 255]);
  assert.deepEqual(rgba(viridis, 255), [253, 231, 37, 255]);
  const magma = colormapTable('magma') as Uint8Array;
  assert.deepEqual(rgba(magma, 0), [0, 0, 4, 255]);
  assert.deepEqual(rgba(magma, 128), [183, 55, 121, 255]);
  assert.deepEqual(rgba(magma, 255), [252, 253, 191, 255]);
});

test('turbo and cividis match the published tables at the ends and the middle', () => {
  const turbo = colormapTable('turbo') as Uint8Array;
  assert.deepEqual(rgba(turbo, 0), [48, 18, 59, 255]);
  assert.deepEqual(rgba(turbo, 128), [164, 252, 60, 255]);
  assert.deepEqual(rgba(turbo, 255), [122, 4, 3, 255]);
  const cividis = colormapTable('cividis') as Uint8Array;
  assert.deepEqual(rgba(cividis, 0), [0, 34, 78, 255]);
  assert.deepEqual(rgba(cividis, 255), [254, 232, 56, 255]);
});

test('gray is the identity ramp, under either spelling', () => {
  for (const name of ['gray', 'grey']) {
    const table = colormapTable(name) as Uint8Array;
    assert.deepEqual(rgba(table, 0), [0, 0, 0, 255]);
    assert.deepEqual(rgba(table, 128), [128, 128, 128, 255]);
    assert.deepEqual(rgba(table, 255), [255, 255, 255, 255]);
  }
});

test('a _r suffix reverses the ramp and case is ignored', () => {
  const reversed = colormapTable('viridis_r') as Uint8Array;
  assert.deepEqual(rgba(reversed, 0), [253, 231, 37, 255]);
  assert.deepEqual(rgba(reversed, 255), [68, 1, 84, 255]);
  const upper = colormapTable('Magma') as Uint8Array;
  assert.deepEqual(rgba(upper, 0), [0, 0, 4, 255]);
});

test('an unknown ramp returns null rather than a guess', () => {
  assert.equal(colormapTable('ylgnbu'), null);
  assert.equal(colormapTable(''), null);
  assert.equal(colormapTable('_r'), null);
});

test('inferno and plasma stay in step with their ramps (monotone perceived lightness direction at the ends)', () => {
  const inferno = colormapTable('inferno') as Uint8Array;
  assert.deepEqual(rgba(inferno, 0), [0, 0, 4, 255]);
  assert.deepEqual(rgba(inferno, 255), [252, 255, 164, 255]);
  const plasma = colormapTable('plasma') as Uint8Array;
  assert.deepEqual(rgba(plasma, 0), [13, 8, 135, 255]);
  assert.deepEqual(rgba(plasma, 255), [240, 249, 33, 255]);
});
