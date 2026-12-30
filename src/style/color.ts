/**
 * CSS colour parsing, to deck.gl's `[r, g, b, a]` with every channel 0-255.
 *
 * Pure (no canvas, no DOM) so the translator is testable under Node.
 */

export type Rgba = [number, number, number, number];

const NAMED: Record<string, string> = {
  aliceblue: 'f0f8ff', antiquewhite: 'faebd7', aqua: '00ffff', aquamarine: '7fffd4',
  azure: 'f0ffff', beige: 'f5f5dc', bisque: 'ffe4c4', black: '000000',
  blanchedalmond: 'ffebcd', blue: '0000ff', blueviolet: '8a2be2', brown: 'a52a2a',
  burlywood: 'deb887', cadetblue: '5f9ea0', chartreuse: '7fff00', chocolate: 'd2691e',
  coral: 'ff7f50', cornflowerblue: '6495ed', cornsilk: 'fff8dc', crimson: 'dc143c',
  cyan: '00ffff', darkblue: '00008b', darkcyan: '008b8b', darkgoldenrod: 'b8860b',
  darkgray: 'a9a9a9', darkgreen: '006400', darkgrey: 'a9a9a9', darkkhaki: 'bdb76b',
  darkmagenta: '8b008b', darkolivegreen: '556b2f', darkorange: 'ff8c00',
  darkorchid: '9932cc', darkred: '8b0000', darksalmon: 'e9967a',
  darkseagreen: '8fbc8f', darkslateblue: '483d8b', darkslategray: '2f4f4f',
  darkslategrey: '2f4f4f', darkturquoise: '00ced1', darkviolet: '9400d3',
  deeppink: 'ff1493', deepskyblue: '00bfff', dimgray: '696969', dimgrey: '696969',
  dodgerblue: '1e90ff', firebrick: 'b22222', floralwhite: 'fffaf0',
  forestgreen: '228b22', fuchsia: 'ff00ff', gainsboro: 'dcdcdc',
  ghostwhite: 'f8f8ff', gold: 'ffd700', goldenrod: 'daa520', gray: '808080',
  green: '008000', greenyellow: 'adff2f', grey: '808080', honeydew: 'f0fff0',
  hotpink: 'ff69b4', indianred: 'cd5c5c', indigo: '4b0082', ivory: 'fffff0',
  khaki: 'f0e68c', lavender: 'e6e6fa', lavenderblush: 'fff0f5', lawngreen: '7cfc00',
  lemonchiffon: 'fffacd', lightblue: 'add8e6', lightcoral: 'f08080',
  lightcyan: 'e0ffff', lightgoldenrodyellow: 'fafad2', lightgray: 'd3d3d3',
  lightgreen: '90ee90', lightgrey: 'd3d3d3', lightpink: 'ffb6c1',
  lightsalmon: 'ffa07a', lightseagreen: '20b2aa', lightskyblue: '87cefa',
  lightslategray: '778899', lightslategrey: '778899', lightsteelblue: 'b0c4de',
  lightyellow: 'ffffe0', lime: '00ff00', limegreen: '32cd32', linen: 'faf0e6',
  magenta: 'ff00ff', maroon: '800000', mediumaquamarine: '66cdaa',
  mediumblue: '0000cd', mediumorchid: 'ba55d3', mediumpurple: '9370db',
  mediumseagreen: '3cb371', mediumslateblue: '7b68ee', mediumspringgreen: '00fa9a',
  mediumturquoise: '48d1cc', mediumvioletred: 'c71585', midnightblue: '191970',
  mintcream: 'f5fffa', mistyrose: 'ffe4e1', moccasin: 'ffe4b5',
  navajowhite: 'ffdead', navy: '000080', oldlace: 'fdf5e6', olive: '808000',
  olivedrab: '6b8e23', orange: 'ffa500', orangered: 'ff4500', orchid: 'da70d6',
  palegoldenrod: 'eee8aa', palegreen: '98fb98', paleturquoise: 'afeeee',
  palevioletred: 'db7093', papayawhip: 'ffefd5', peachpuff: 'ffdab9',
  peru: 'cd853f', pink: 'ffc0cb', plum: 'dda0dd', powderblue: 'b0e0e6',
  purple: '800080', rebeccapurple: '663399', red: 'ff0000', rosybrown: 'bc8f8f',
  royalblue: '4169e1', saddlebrown: '8b4513', salmon: 'fa8072',
  sandybrown: 'f4a460', seagreen: '2e8b57', seashell: 'fff5ee', sienna: 'a0522d',
  silver: 'c0c0c0', skyblue: '87ceeb', slateblue: '6a5acd', slategray: '708090',
  slategrey: '708090', snow: 'fffafa', springgreen: '00ff7f', steelblue: '4682b4',
  tan: 'd2b48c', teal: '008080', thistle: 'd8bfd8', tomato: 'ff6347',
  turquoise: '40e0d0', violet: 'ee82ee', wheat: 'f5deb3', white: 'ffffff',
  whitesmoke: 'f5f5f5', yellow: 'ffff00', yellowgreen: '9acd32'
};

const clamp255 = (n: number): number => (n < 0 ? 0 : n > 255 ? 255 : Math.round(n));

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [clamp255((r + m) * 255), clamp255((g + m) * 255), clamp255((b + m) * 255)];
}

/**
 * Parse a CSS colour string. Returns null for anything unrecognised, so the
 * caller can record a diagnostic rather than silently drawing black.
 */
export function parseColor(input: unknown): Rgba | null {
  if (Array.isArray(input)) {
    // Already a deck.gl colour, or an ["rgb"...] result handed through.
    const [r, g, b, a] = input as number[];
    if (typeof r === 'number' && typeof g === 'number' && typeof b === 'number') {
      return [clamp255(r), clamp255(g), clamp255(b), a === undefined ? 255 : clamp255(a)];
    }
    return null;
  }
  if (typeof input !== 'string') return null;

  let s = input.trim().toLowerCase();
  if (s === 'transparent') return [0, 0, 0, 0];

  const named = NAMED[s];
  if (named) s = '#' + named;

  if (s.startsWith('#')) {
    const hex = s.slice(1);
    const h = (i: number): number => parseInt(hex[i]! + hex[i]!, 16);
    const p = (i: number): number => parseInt(hex.slice(i, i + 2), 16);
    if (hex.length === 3) return [h(0), h(1), h(2), 255];
    if (hex.length === 4) return [h(0), h(1), h(2), h(3)];
    if (hex.length === 6) return [p(0), p(2), p(4), 255];
    if (hex.length === 8) return [p(0), p(2), p(4), p(6)];
    return null;
  }

  const fn = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(s);
  if (!fn) return null;
  const name = fn[1]!;
  const parts = fn[2]!
    .split(/[,/\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (parts.length < 3) return null;

  const num = (t: string, scale: number): number =>
    t.endsWith('%') ? (parseFloat(t) / 100) * scale : parseFloat(t);
  const alpha = parts[3] === undefined ? 1 : num(parts[3], 1);

  if (name.startsWith('rgb')) {
    return [
      clamp255(num(parts[0]!, 255)),
      clamp255(num(parts[1]!, 255)),
      clamp255(num(parts[2]!, 255)),
      clamp255(alpha * 255)
    ];
  }
  const [r, g, b] = hslToRgb(parseFloat(parts[0]!), num(parts[1]!, 1), num(parts[2]!, 1));
  return [r, g, b, clamp255(alpha * 255)];
}

/** Linear interpolation in sRGB, premultiplied-free. */
export function mixColor(a: Rgba, b: Rgba, t: number): Rgba {
  return [
    clamp255(a[0] + (b[0] - a[0]) * t),
    clamp255(a[1] + (b[1] - a[1]) * t),
    clamp255(a[2] + (b[2] - a[2]) * t),
    clamp255(a[3] + (b[3] - a[3]) * t)
  ];
}

/** Multiply a colour's alpha channel by `factor` (used for Layer `opacity`). */
export function scaleAlpha(c: Rgba, factor: number): Rgba {
  return [c[0], c[1], c[2], clamp255(c[3] * factor)];
}
