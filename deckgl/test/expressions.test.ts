import { describe, expect, it } from 'vitest';
import { compile, convertLegacyFilter, isLegacyFilter } from '../src/style/expressions.js';
import { parseColor, mixColor } from '../src/style/color.js';

const f = (properties: Record<string, unknown>, geometry = 'Point') => ({
  properties,
  geometry: { type: geometry }
});

describe('literals and dependency flags', () => {
  it('passes constants through and reports no dependencies', () => {
    const c = compile('#ff0000');
    expect(c.eval(null, 0)).toBe('#ff0000');
    expect(c.constant).toBe(true);
    expect(c.zoomDependent).toBe(false);
    expect(c.featureDependent).toBe(false);
  });

  it('treats a plain array as a literal, not an expression', () => {
    const c = compile([2, 4]);
    expect(c.eval(null, 0)).toEqual([2, 4]);
    expect(c.constant).toBe(true);
  });

  it('flags a feature dependency for get', () => {
    const c = compile(['get', 'name']);
    expect(c.featureDependent).toBe(true);
    expect(c.zoomDependent).toBe(false);
    expect(c.eval(f({ name: 'Shop' }), 0)).toBe('Shop');
  });

  it('flags a zoom dependency', () => {
    const c = compile(['interpolate', ['linear'], ['zoom'], 0, 1, 10, 5]);
    expect(c.zoomDependent).toBe(true);
    expect(c.featureDependent).toBe(false);
  });

  it('flags both when an expression mixes them', () => {
    const c = compile([
      'interpolate',
      ['linear'],
      ['zoom'],
      0,
      ['get', 'small'],
      10,
      ['get', 'big']
    ]);
    expect(c.zoomDependent).toBe(true);
    expect(c.featureDependent).toBe(true);
  });
});

describe('match', () => {
  const expr = ['match', ['get', 'kind'], 'park', '#0a0', ['lake', 'pond'], '#00a', '#999'];

  it('matches a single label', () => {
    expect(compile(expr).eval(f({ kind: 'park' }), 0)).toBe('#0a0');
  });
  it('matches any label in an array', () => {
    expect(compile(expr).eval(f({ kind: 'pond' }), 0)).toBe('#00a');
  });
  it('falls back', () => {
    expect(compile(expr).eval(f({ kind: 'other' }), 0)).toBe('#999');
    expect(compile(expr).eval(f({}), 0)).toBe('#999');
  });
});

describe('step', () => {
  const expr = ['step', ['get', 'pop'], 2, 1000, 5, 100000, 12];

  it('returns the base below the first stop', () => {
    expect(compile(expr).eval(f({ pop: 10 }), 0)).toBe(2);
  });
  it('is inclusive at a stop', () => {
    expect(compile(expr).eval(f({ pop: 1000 }), 0)).toBe(5);
  });
  it('takes the last stop above the range', () => {
    expect(compile(expr).eval(f({ pop: 5e6 }), 0)).toBe(12);
  });
});

describe('interpolate', () => {
  it('interpolates numbers linearly', () => {
    const c = compile(['interpolate', ['linear'], ['zoom'], 0, 0, 10, 100]);
    expect(c.eval(null, 5)).toBeCloseTo(50);
    expect(c.eval(null, 0)).toBe(0);
    expect(c.eval(null, 10)).toBe(100);
  });

  it('clamps outside the stop range', () => {
    const c = compile(['interpolate', ['linear'], ['zoom'], 4, 2, 8, 6]);
    expect(c.eval(null, 1)).toBe(2);
    expect(c.eval(null, 20)).toBe(6);
  });

  it('interpolates colours into deck.gl RGBA', () => {
    const c = compile(['interpolate', ['linear'], ['zoom'], 0, '#000000', 10, '#ffffff']);
    expect(c.eval(null, 5)).toEqual([128, 128, 128, 255]);
  });

  it('applies an exponential base', () => {
    const lin = compile(['interpolate', ['linear'], ['zoom'], 0, 0, 10, 100]);
    const exp = compile(['interpolate', ['exponential', 2], ['zoom'], 0, 0, 10, 100]);
    // base > 1 weights the output toward the upper stop late in the range
    expect(Number(exp.eval(null, 5))).toBeLessThan(Number(lin.eval(null, 5)));
  });

  it('interpolates arrays element-wise', () => {
    const c = compile(['interpolate', ['linear'], ['zoom'], 0, [0, 0], 10, [10, 20]]);
    expect(c.eval(null, 5)).toEqual([5, 10]);
  });

  it('reports hcl/lab interpolation as approximated', () => {
    const warnings: string[] = [];
    compile(['interpolate-hcl', ['linear'], ['zoom'], 0, '#000', 10, '#fff'], (op) =>
      warnings.push(op)
    );
    expect(warnings).toContain('interpolate-hcl');
  });
});

describe('case and logic', () => {
  it('takes the first true branch', () => {
    const c = compile([
      'case',
      ['>', ['get', 'n'], 10],
      'big',
      ['>', ['get', 'n'], 5],
      'medium',
      'small'
    ]);
    expect(c.eval(f({ n: 20 }), 0)).toBe('big');
    expect(c.eval(f({ n: 7 }), 0)).toBe('medium');
    expect(c.eval(f({ n: 1 }), 0)).toBe('small');
  });

  it('treats a missing property as false in a comparison', () => {
    expect(compile(['>', ['get', 'missing'], 0]).eval(f({}), 0)).toBe(false);
  });

  it('evaluates all/any/!', () => {
    expect(compile(['all', true, ['has', 'a']]).eval(f({ a: 1 }), 0)).toBe(true);
    expect(compile(['all', true, ['has', 'b']]).eval(f({ a: 1 }), 0)).toBe(false);
    expect(compile(['any', false, ['has', 'a']]).eval(f({ a: 1 }), 0)).toBe(true);
    expect(compile(['!', ['has', 'a']]).eval(f({ a: 1 }), 0)).toBe(false);
  });

  it('does not coerce across types in ==', () => {
    expect(compile(['==', ['get', 'n'], '5']).eval(f({ n: 5 }), 0)).toBe(false);
    expect(compile(['==', ['get', 'n'], 5]).eval(f({ n: 5 }), 0)).toBe(true);
  });
});

describe('geometry-type', () => {
  it('reports the simple type without a Multi prefix', () => {
    const c = compile(['geometry-type']);
    expect(c.eval(f({}, 'MultiPolygon'), 0)).toBe('Polygon');
    expect(c.eval(f({}, 'LineString'), 0)).toBe('LineString');
  });
});

describe('strings and maths', () => {
  it('concatenates', () => {
    expect(compile(['concat', ['get', 'a'], ' / ', ['get', 'b']]).eval(f({ a: 'x', b: 'y' }), 0)).toBe(
      'x / y'
    );
  });
  it('coalesces past null and undefined', () => {
    expect(compile(['coalesce', ['get', 'missing'], ['get', 'name'], 'fallback']).eval(f({ name: 'n' }), 0)).toBe('n');
    expect(compile(['coalesce', ['get', 'missing'], 'fallback']).eval(f({}), 0)).toBe('fallback');
  });
  it('does arithmetic', () => {
    expect(compile(['*', ['get', 'n'], 2]).eval(f({ n: 21 }), 0)).toBe(42);
    expect(compile(['max', 1, ['get', 'n'], 3]).eval(f({ n: 2 }), 0)).toBe(3);
    expect(compile(['round', ['/', 7, 2]]).eval(null, 0)).toBe(4);
  });
  it('binds let/var', () => {
    const c = compile(['let', 'half', ['/', ['get', 'n'], 2], ['+', ['var', 'half'], 1]]);
    expect(c.eval(f({ n: 10 }), 0)).toBe(6);
  });
});

describe('unsupported operators', () => {
  it('reports renderer-only operators and evaluates to undefined', () => {
    const seen: string[] = [];
    const c = compile(['feature-state', 'hover'], (op) => seen.push(op));
    expect(c.eval(f({}), 0)).toBeUndefined();
    expect(seen).toContain('feature-state');
  });

  it('reports an unknown operator', () => {
    const seen: string[] = [];
    compile(['not-a-real-operator', 1], (op) => seen.push(op));
    expect(seen).toContain('not-a-real-operator');
  });
});

describe('legacy filter syntax', () => {
  it('detects legacy comparisons', () => {
    expect(isLegacyFilter(['==', 'class', 'park'])).toBe(true);
    expect(isLegacyFilter(['==', ['get', 'class'], 'park'])).toBe(false);
    expect(isLegacyFilter(['!in', 'class', 'a', 'b'])).toBe(true);
    expect(isLegacyFilter(['all', ['==', 'a', 1]])).toBe(true);
  });

  it('tells the two spellings of `in` apart by shape, not by length', () => {
    // Legacy: a bare key, then the values.
    expect(isLegacyFilter(['in', 'class', 'path'])).toBe(true);
    expect(isLegacyFilter(['in', 'class', 'path', 'track'])).toBe(true);
    expect(isLegacyFilter(['in', 'class'])).toBe(true);
    // Expression: an expression needle, or an array haystack.
    expect(isLegacyFilter(['in', ['get', 'class'], ['literal', ['path']]])).toBe(false);
    expect(isLegacyFilter(['in', 'path', ['literal', ['path', 'track']]])).toBe(false);
  });

  it('keeps a three-element `in` expression working as a filter', () => {
    const c = compile(['in', ['get', 'class'], ['literal', ['path', 'track']]]);
    expect(c.eval(f({ class: 'path' }), 0)).toBe(true);
    expect(c.eval(f({ class: 'track' }), 0)).toBe(true);
    expect(c.eval(f({ class: 'motorway' }), 0)).toBe(false);
  });

  it('converts $type and $id', () => {
    expect(convertLegacyFilter(['==', '$type', 'Polygon'])).toEqual([
      '==',
      ['geometry-type'],
      'Polygon'
    ]);
    expect(convertLegacyFilter(['==', '$id', 7])).toEqual(['==', ['id'], 7]);
  });

  it('evaluates a legacy filter after conversion', () => {
    const c = compile(['all', ['==', 'class', 'park'], ['!has', 'private']]);
    expect(c.eval(f({ class: 'park' }), 0)).toBe(true);
    expect(c.eval(f({ class: 'park', private: true }), 0)).toBe(false);
    expect(c.eval(f({ class: 'water' }), 0)).toBe(false);
  });

  it('converts none to a negated any', () => {
    const c = compile(['none', ['==', 'a', 1], ['==', 'b', 2]]);
    expect(c.eval(f({ a: 1 }), 0)).toBe(false);
    expect(c.eval(f({ a: 9 }), 0)).toBe(true);
  });
});

describe('legacy {stops} functions', () => {
  it('evaluates a zoom function', () => {
    const c = compile({ stops: [[0, 1], [10, 11]] });
    expect(c.zoomDependent).toBe(true);
    expect(c.eval(null, 5)).toBeCloseTo(6);
  });

  it('evaluates a categorical property function', () => {
    const c = compile({
      property: 'kind',
      type: 'categorical',
      stops: [['a', '#f00'], ['b', '#0f0']],
      default: '#000'
    });
    expect(c.featureDependent).toBe(true);
    expect(c.eval(f({ kind: 'b' }), 0)).toBe('#0f0');
    expect(c.eval(f({ kind: 'z' }), 0)).toBe('#000');
  });

  it('evaluates an interval function', () => {
    const c = compile({ property: 'n', type: 'interval', stops: [[0, 'low'], [10, 'high']] });
    expect(c.eval(f({ n: 5 }), 0)).toBe('low');
    expect(c.eval(f({ n: 15 }), 0)).toBe('high');
  });
});

describe('colour parsing', () => {
  it('parses the forms MapLibre accepts', () => {
    expect(parseColor('#fff')).toEqual([255, 255, 255, 255]);
    expect(parseColor('#ff000080')).toEqual([255, 0, 0, 128]);
    expect(parseColor('rgb(1, 2, 3)')).toEqual([1, 2, 3, 255]);
    expect(parseColor('rgba(1,2,3,0.5)')).toEqual([1, 2, 3, 128]);
    expect(parseColor('hsl(0, 100%, 50%)')).toEqual([255, 0, 0, 255]);
    expect(parseColor('steelblue')).toEqual([70, 130, 180, 255]);
    expect(parseColor('transparent')).toEqual([0, 0, 0, 0]);
  });

  it('returns null for nonsense rather than black', () => {
    expect(parseColor('not-a-colour')).toBeNull();
    expect(parseColor(undefined)).toBeNull();
  });

  it('mixes colours channel-wise', () => {
    expect(mixColor([0, 0, 0, 255], [10, 20, 30, 255], 0.5)).toEqual([5, 10, 15, 255]);
  });
});
