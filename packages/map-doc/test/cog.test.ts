import assert from 'node:assert/strict';
import test from 'node:test';
import { cogRenderParams } from '../src/index.ts';
import type { CogSource } from '../src/index.ts';

const cog = (extra: Partial<CogSource> = {}): CogSource => ({ type: 'cog', href: 'https://x/B08.tif', ...extra });

test('band 1 rescale is flattened to a [min, max] pair', () => {
  const params = cogRenderParams(cog({ rescale: [[0, 5000]] }));
  assert.deepEqual(params.rescale, [0, 5000]);
  assert.deepEqual(params.dropped, []);
});

test('a numeric nodata is carried and a string one is reported dropped', () => {
  assert.equal(cogRenderParams(cog({ nodata: 0 })).nodata, 0);
  const asString = cogRenderParams(cog({ nodata: 'nan' }));
  assert.equal(asString.nodata, undefined);
  assert.deepEqual(asString.dropped, ['nodata']);
});

test('the extra bands of a multi-band rescale are reported', () => {
  const params = cogRenderParams(cog({ rescale: [[0, 4000], [0, 3000], [0, 3000]] }));
  assert.deepEqual(params.rescale, [0, 4000]);
  assert.deepEqual(params.dropped, ['rescale[1..2]']);
});

test('a rescale that is not a usable pair is reported rather than guessed at', () => {
  for (const rescale of [[[5000, 0]], [[0]], [['a', 'b']], []] as unknown as number[][][]) {
    const params = cogRenderParams(cog({ rescale: rescale as unknown as number[][] }));
    assert.equal(params.rescale, undefined);
    assert.deepEqual(params.dropped, ['rescale']);
  }
});

test('colormap_name is read, and the parameters a GPU pipeline cannot apply are listed', () => {
  const params = cogRenderParams(cog({ colormap_name: 'magma', bidx: [1], resampling: 'bilinear' }));
  assert.equal(params.colormapName, 'magma');
  assert.deepEqual(params.dropped, ['bidx', 'resampling']);
});

test('a bare cog source drops nothing', () => {
  assert.deepEqual(cogRenderParams(cog()), { dropped: [] });
});
