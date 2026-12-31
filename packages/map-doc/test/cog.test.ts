import assert from 'node:assert/strict';
import test from 'node:test';
import { cogFloatTextureFormat, cogRenderParams, MAX_NORMALIZED_BITS, SAMPLE_FORMAT, shaderRescale } from '../src/index.ts';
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

// How a client that draws the file itself has to read the file's own pixels.

test('one float band maps to a float texture, and nothing else does', () => {
  assert.equal(cogFloatTextureFormat({ sampleFormat: SAMPLE_FORMAT.float, bitsPerSample: 32, samplesPerPixel: 1 }), 'r32float');
  assert.equal(cogFloatTextureFormat({ sampleFormat: SAMPLE_FORMAT.float, bitsPerSample: 16, samplesPerPixel: 1 }), 'r16float');
  // Unsigned is the case deck.gl-raster infers for itself.
  assert.equal(cogFloatTextureFormat({ sampleFormat: SAMPLE_FORMAT.uint, bitsPerSample: 16, samplesPerPixel: 1 }), undefined);
  // Signed integers need an integer sampler the greyscale stage does not use.
  assert.equal(cogFloatTextureFormat({ sampleFormat: SAMPLE_FORMAT.int, bitsPerSample: 16, samplesPerPixel: 1 }), undefined);
  assert.equal(cogFloatTextureFormat({ sampleFormat: SAMPLE_FORMAT.float, bitsPerSample: 32, samplesPerPixel: 3 }), undefined);
  assert.equal(cogFloatTextureFormat({ sampleFormat: SAMPLE_FORMAT.float, bitsPerSample: 64, samplesPerPixel: 1 }), undefined);
  assert.equal(cogFloatTextureFormat({}), undefined);
});

test('a float display range reaches the shader as the document wrote it', () => {
  // WorldPop children per 100 m cell: Float32, counts, declared 0–30.
  assert.deepEqual(shaderRescale([0, 30], { sampleFormat: SAMPLE_FORMAT.float, bitsPerSample: 32 }), [0, 30]);
});

test('an unsigned display range is divided by the range of its own texture', () => {
  // Sentinel-2 L2A reflectance: Uint16, declared 0–4000 of a 65535 texture.
  assert.deepEqual(shaderRescale([0, 4000], { sampleFormat: SAMPLE_FORMAT.uint, bitsPerSample: 16 }), [0, 4000 / 65535]);
  assert.deepEqual(shaderRescale([0, 255], { sampleFormat: SAMPLE_FORMAT.uint, bitsPerSample: 8 }), [0, 1]);
});

test('a range or a bit depth the shader cannot express is refused, not guessed at', () => {
  const uint16 = { sampleFormat: SAMPLE_FORMAT.uint, bitsPerSample: 16 };
  assert.equal(shaderRescale([30, 0], uint16), null);
  assert.equal(shaderRescale([0], uint16), null);
  assert.equal(shaderRescale(undefined, uint16), null);
  assert.equal(shaderRescale([Number.NaN, 1], uint16), null);
  // A 32-bit UNSIGNED sample is not carried in a normalized texture.
  assert.equal(shaderRescale([0, 30], { sampleFormat: SAMPLE_FORMAT.uint, bitsPerSample: MAX_NORMALIZED_BITS + 16 }), null);
});
