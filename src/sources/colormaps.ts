/**
 * Colour ramps for `cog` sources' `colormap_name`.
 *
 * The STAC render extension names ramps without defining them — the names
 * come from rio-tiler / matplotlib, which is a dependency the map document
 * does not declare. These are hand-sampled approximations of the common
 * ones, which is the honest state of `colormap_name` portability.
 */

import type { Rgba } from '../style/color.js';

type Stops = Array<[number, number, number]>;

const RAMPS: Record<string, Stops> = {
  viridis: [
    [68, 1, 84],
    [72, 40, 120],
    [62, 74, 137],
    [49, 104, 142],
    [38, 130, 142],
    [31, 158, 137],
    [53, 183, 121],
    [109, 205, 89],
    [180, 222, 44],
    [253, 231, 37]
  ],
  magma: [
    [0, 0, 4],
    [28, 16, 68],
    [79, 18, 123],
    [129, 37, 129],
    [181, 54, 122],
    [229, 80, 100],
    [251, 135, 97],
    [254, 194, 135],
    [252, 253, 191]
  ],
  plasma: [
    [13, 8, 135],
    [84, 2, 163],
    [139, 10, 165],
    [185, 50, 137],
    [219, 92, 104],
    [244, 136, 73],
    [254, 188, 43],
    [240, 249, 33]
  ],
  inferno: [
    [0, 0, 4],
    [31, 12, 72],
    [85, 15, 109],
    [136, 34, 106],
    [186, 54, 85],
    [227, 89, 51],
    [249, 142, 9],
    [249, 201, 50],
    [252, 255, 164]
  ],
  blues: [
    [247, 251, 255],
    [222, 235, 247],
    [198, 219, 239],
    [158, 202, 225],
    [107, 174, 214],
    [66, 146, 198],
    [33, 113, 181],
    [8, 81, 156],
    [8, 48, 107]
  ],
  reds: [
    [255, 245, 240],
    [254, 224, 210],
    [252, 187, 161],
    [252, 146, 114],
    [251, 106, 74],
    [239, 59, 44],
    [203, 24, 29],
    [165, 15, 21],
    [103, 0, 13]
  ],
  greens: [
    [247, 252, 245],
    [229, 245, 224],
    [199, 233, 192],
    [161, 217, 155],
    [116, 196, 118],
    [65, 171, 93],
    [35, 139, 69],
    [0, 109, 44],
    [0, 68, 27]
  ],
  greys: [
    [255, 255, 255],
    [0, 0, 0]
  ],
  gray: [
    [0, 0, 0],
    [255, 255, 255]
  ],
  terrain: [
    [51, 102, 153],
    [85, 170, 127],
    [170, 212, 128],
    [229, 229, 153],
    [178, 153, 128],
    [140, 115, 102],
    [255, 255, 255]
  ],
  rdylgn: [
    [165, 0, 38],
    [215, 48, 39],
    [244, 109, 67],
    [253, 174, 97],
    [254, 224, 139],
    [217, 239, 139],
    [166, 217, 106],
    [102, 189, 99],
    [26, 152, 80],
    [0, 104, 55]
  ]
};

RAMPS.greys_r = [...RAMPS.greys!].reverse();
RAMPS.viridis_r = [...RAMPS.viridis!].reverse();
RAMPS.blues_r = [...RAMPS.blues!].reverse();

export function hasColormap(name: string): boolean {
  return name.toLowerCase() in RAMPS;
}

export const KNOWN_COLORMAPS = Object.keys(RAMPS);

/** Sample a named ramp at `t` in 0..1. */
export function sampleRamp(name: string, t: number): [number, number, number] {
  const stops = RAMPS[name.toLowerCase()] ?? RAMPS.viridis!;
  const clamped = t <= 0 ? 0 : t >= 1 ? 1 : t;
  const pos = clamped * (stops.length - 1);
  const i = Math.floor(pos);
  const frac = pos - i;
  const a = stops[i]!;
  const b = stops[Math.min(i + 1, stops.length - 1)]!;
  return [
    Math.round(a[0] + (b[0] - a[0]) * frac),
    Math.round(a[1] + (b[1] - a[1]) * frac),
    Math.round(a[2] + (b[2] - a[2]) * frac)
  ];
}

/** Build a 256-entry lookup table once per layer. */
export function buildLut(name: string): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = sampleRamp(name, i / 255);
    lut[i * 3] = r;
    lut[i * 3 + 1] = g;
    lut[i * 3 + 2] = b;
  }
  return lut;
}

/** An explicit `colormap`: a value -> colour lookup, as the render extension gives it. */
export function explicitColormap(
  map: Record<string, number[]>
): Map<number, Rgba> {
  const out = new Map<number, Rgba>();
  for (const [key, value] of Object.entries(map)) {
    const n = Number(key);
    if (!Number.isFinite(n) || !Array.isArray(value)) continue;
    out.set(n, [value[0] ?? 0, value[1] ?? 0, value[2] ?? 0, value[3] ?? 255] as Rgba);
  }
  return out;
}
