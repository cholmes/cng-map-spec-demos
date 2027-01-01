/**
 * The COG GPU path's two pure halves: the planner that chooses between the
 * shader chain and the CPU `colorize` fallback, and the module chain it
 * builds for a tile.
 *
 * Neither needs a GPU, which is the point of keeping them separate from the
 * texture uploads.
 */

import { describe, expect, it } from 'vitest';

import {
  bandSamples,
  cogRenderPipeline,
  deinterleaveBand,
  planCogGpu,
  unormScale,
  type CogFileFacts,
  type CogGpuPlan,
  type GpuTexture,
  type RasterModuleSet
} from '../src/sources/cog-gpu.js';
import type { CogSource } from '../src/types.js';

const cog = (extra: Partial<CogSource> = {}): CogSource => ({
  type: 'cog',
  href: 'https://example.com/x.tif',
  ...extra
});

const facts = (extra: Partial<CogFileFacts> = {}): CogFileFacts => ({
  sampleFormat: 'uint',
  bitsPerSample: 8,
  samplesPerPixel: 1,
  fileNodata: null,
  ...extra
});

const gpu = (plan: CogGpuPlan): Extract<CogGpuPlan, { kind: 'gpu' }> => {
  if (plan.kind !== 'gpu') throw new Error(`expected a GPU plan, got cpu: ${plan.reason}`);
  return plan;
};

const note = (plan: CogGpuPlan, construct: string): string | undefined =>
  plan.notes.find((n) => n.construct === construct)?.message;

describe('planCogGpu', () => {
  it('draws an 8-bit three-band scene with no rescale module at all', () => {
    // A unorm texture already spans the dtype, so [0, 255] is the identity.
    const plan = gpu(planCogGpu(cog({ nodata: 0 }), facts({ samplesPerPixel: 3 })));
    expect(plan.bands).toEqual([0, 1, 2]);
    expect(plan.rescale01).toBeNull();
    expect(plan.nodata01).toBe(0);
    expect(plan.lut).toBeNull();
    expect(plan.filter).toBe('linear');
  });

  it('converts rescale from data units to texture units', () => {
    const plan = gpu(
      planCogGpu(
        cog({ bidx: [1], rescale: [[0, 255]] }),
        facts({ bitsPerSample: 16, samplesPerPixel: 1 })
      )
    );
    expect(plan.rescale01).toEqual([0, 255 / 65535]);
    expect(unormScale(16)).toBe(65535);
  });

  it('converts a declared nodata the same way, and prefers it over the file tag', () => {
    const plan = gpu(
      planCogGpu(
        cog({ nodata: 10, rescale: [[0, 100]] }),
        facts({ bitsPerSample: 16, fileNodata: 7 })
      )
    );
    expect(plan.nodata01).toBe(10 / 65535);
  });

  it('reads nodata from the file when the document gives none', () => {
    const plan = gpu(planCogGpu(cog(), facts({ fileNodata: 255 })));
    expect(plan.nodata01).toBe(1);
  });

  /* ---- the cases that must stay on the CPU ---- */

  it('sends a non-8-bit band with no rescale back to the CPU', () => {
    // The CPU default there is a per-tile min/max stretch, which no uniform
    // can express.
    const plan = planCogGpu(cog({ bidx: [1] }), facts({ bitsPerSample: 16 }));
    expect(plan.kind).toBe('cpu');
    expect(plan.kind === 'cpu' && plan.reason).toMatch(/min\/max/);
  });

  it('sends float and signed samples back to the CPU', () => {
    for (const sampleFormat of ['float', 'int'] as const) {
      const plan = planCogGpu(cog({ rescale: [[0, 1]] }), facts({ sampleFormat }));
      expect(plan.kind).toBe('cpu');
    }
  });

  it('sends an explicit colormap back to the CPU, for an exact lookup', () => {
    const plan = planCogGpu(cog({ colormap: { '1': [255, 0, 0, 255] } }), facts());
    expect(plan.kind).toBe('cpu');
    expect(plan.kind === 'cpu' && plan.reason).toMatch(/exact value lookup/);
  });

  it('sends a bidx outside the file back to the CPU', () => {
    const plan = planCogGpu(cog({ bidx: [4] }), facts({ samplesPerPixel: 3 }));
    expect(plan.kind).toBe('cpu');
  });

  /* ---- the diagnostics the spec work turns on ---- */

  it('keeps the no-rescale warning the CPU path emits', () => {
    const plan = planCogGpu(cog({ bidx: [1] }), facts());
    expect(note(plan, 'rescale')).toMatch(/no rescale given/);
  });

  it('substitutes viridis for an unknown ramp, and says so', () => {
    const plan = gpu(planCogGpu(cog({ bidx: [1], colormap_name: 'turbo-ish' }), facts()));
    expect(note(plan, 'colormap_name')).toMatch(/not one this client ships/);
    expect(plan.lut).not.toBeNull();
  });

  it('builds a grey ramp for a lone band with no colormap_name', () => {
    const plan = gpu(planCogGpu(cog({ bidx: [1] }), facts()));
    expect(plan.lut).not.toBeNull();
  });

  /*
   * The Namib document gives B04 a `colormap_name` and B08 none, so one band
   * renders in magma and the next in grey. That is the document's doing, and
   * the panel has to say so or it reads as a bug in the client.
   */
  it('says why a lone band with no colormap_name came out grey', () => {
    const plan = gpu(planCogGpu(cog({ bidx: [1], rescale: [[0, 5000]] }), facts()));
    expect(note(plan, 'colormap_name')).toMatch(/names no colormap_name/);
  });

  it('keeps the multi-band wording when there are bands to choose between', () => {
    const plan = gpu(planCogGpu(cog({ bidx: [1] }), facts({ samplesPerPixel: 3 })));
    expect(note(plan, 'cog')).toMatch(/drawing band 1 in greyscale/);
    expect(note(plan, 'colormap_name')).toBeUndefined();
  });

  it('uses one band when bidx names neither 1 nor 3, and reports it', () => {
    const plan = gpu(planCogGpu(cog({ bidx: [2, 3] }), facts({ samplesPerPixel: 4 })));
    expect(plan.bands).toEqual([1]);
    expect(note(plan, 'bidx')).toMatch(/only 1 \(colormapped\) or 3 \(RGB\)/);
  });

  it('applies the first range when rescale differs per band, and reports it', () => {
    const plan = gpu(
      planCogGpu(
        cog({
          bidx: [1, 2, 3],
          rescale: [
            [0, 100],
            [0, 200],
            [0, 300]
          ]
        }),
        facts({ samplesPerPixel: 3 })
      )
    );
    expect(plan.rescale01).toEqual([0, 100 / 255]);
    expect(note(plan, 'rescale')).toMatch(/one uniform pair/);
  });

  it('accepts matching per-band ranges without a complaint', () => {
    const plan = gpu(
      planCogGpu(
        cog({
          bidx: [1, 2, 3],
          rescale: [
            [0, 100],
            [0, 100],
            [0, 100]
          ]
        }),
        facts({ samplesPerPixel: 3 })
      )
    );
    expect(note(plan, 'rescale')).toBeUndefined();
  });

  it('maps resampling onto a texture filter', () => {
    expect(gpu(planCogGpu(cog({ resampling: 'nearest' }), facts())).filter).toBe('nearest');
    expect(gpu(planCogGpu(cog({ resampling: 'bilinear' }), facts())).filter).toBe('linear');
    const cubic = gpu(planCogGpu(cog({ resampling: 'cubic' }), facts()));
    expect(cubic.filter).toBe('linear');
    expect(note(cubic, 'resampling')).toMatch(/no texture-filter equivalent/);
  });
});

/* ------------------------------------------------------------------ */

const texture = (): GpuTexture => ({ destroy: () => {} });

const modules: RasterModuleSet = {
  CompositeBands: { name: 'compositeBands' },
  MaskTexture: { name: 'mask-texture' },
  FilterNoDataVal: { name: 'nodata' },
  LinearRescale: { name: 'linearRescale' },
  BlackIsZero: { name: 'black-is-zero' },
  Colormap: { name: 'colormap' },
  buildCompositeBandsProps: (mapping, bands) => ({ mapping, slots: [...bands.keys()] })
};

const names = (plan: Extract<CogGpuPlan, { kind: 'gpu' }>, tile: Parameters<typeof cogRenderPipeline>[1], lutTexture: GpuTexture | null = null): string[] =>
  cogRenderPipeline(plan, tile, modules, lutTexture).map((m) => m.module.name);

describe('cogRenderPipeline', () => {
  const base: Extract<CogGpuPlan, { kind: 'gpu' }> = {
    kind: 'gpu',
    bands: [0],
    rescale01: [0, 0.5],
    nodata01: 0,
    lut: null,
    filter: 'linear',
    notes: []
  };

  it('discards before it rescales, so the sentinel never joins the ramp', () => {
    expect(names(base, { textures: [texture()] })).toEqual([
      'compositeBands',
      'nodata',
      'linearRescale',
      'black-is-zero'
    ]);
  });

  it('puts the file mask ahead of the nodata test', () => {
    expect(names(base, { textures: [texture()], mask: texture() })).toEqual([
      'compositeBands',
      'mask-texture',
      'nodata',
      'linearRescale',
      'black-is-zero'
    ]);
  });

  it('ends on the colormap when there is a ramp and a texture for it', () => {
    const plan = { ...base, lut: new Uint8ClampedArray(768) };
    expect(names(plan, { textures: [texture()] }, texture()).at(-1)).toBe('colormap');
  });

  it('falls back to greyscale when the ramp texture is not up yet', () => {
    const plan = { ...base, lut: new Uint8ClampedArray(768) };
    expect(names(plan, { textures: [texture()] }, null).at(-1)).toBe('black-is-zero');
  });

  it('leaves three bands as colour: no greyscale and no ramp', () => {
    const plan = { ...base, bands: [0, 1, 2] };
    expect(names(plan, { textures: [texture(), texture(), texture()] })).toEqual([
      'compositeBands',
      'nodata',
      'linearRescale'
    ]);
  });

  it('omits the modules whose parameters the document never gave', () => {
    const plan = { ...base, nodata01: null, rescale01: null };
    expect(names(plan, { textures: [texture()] })).toEqual(['compositeBands', 'black-is-zero']);
  });

  it('maps bands onto RGB in bidx order', () => {
    const plan = { ...base, bands: [2, 1, 0] };
    const chain = cogRenderPipeline(plan, { textures: [texture(), texture(), texture()] }, modules, null);
    expect(chain[0]!.props).toMatchObject({
      mapping: { r: 'b0', g: 'b1', b: 'b2' },
      slots: ['b0', 'b1', 'b2']
    });
  });

  it('passes the converted uniforms through, not the document values', () => {
    const chain = cogRenderPipeline(base, { textures: [texture()] }, modules, null);
    expect(chain[1]!.props).toEqual({ value: 0 });
    expect(chain[2]!.props).toEqual({ rescaleMin: 0, rescaleMax: 0.5 });
  });
});

/* ------------------------------------------------------------------ */

describe('band extraction', () => {
  it('pulls one band out of a pixel-interleaved tile', () => {
    const rgb = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const out = new Uint8Array(4);
    expect([...deinterleaveBand(rgb, 3, 1, out)]).toEqual([2, 5, 8, 11]);
  });

  it('takes a band-separate tile as it comes', () => {
    const bands = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
    const array = {
      width: 2,
      height: 1,
      count: 2,
      mask: null,
      layout: 'band-separate' as const,
      bands
    };
    expect(bandSamples(array, 1)).toBe(bands[1]);
  });

  it('de-interleaves a pixel-interleaved tile into the same typed array kind', () => {
    const array = {
      width: 2,
      height: 1,
      count: 2,
      mask: null,
      layout: 'pixel-interleaved' as const,
      data: new Uint16Array([1, 2, 3, 4])
    };
    const band = bandSamples(array, 0);
    expect(band).toBeInstanceOf(Uint16Array);
    expect([...(band as unknown as Uint16Array)]).toEqual([1, 3]);
  });
});
