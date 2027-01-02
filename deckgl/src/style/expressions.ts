/**
 * A MapLibre style-expression evaluator, compiled to JavaScript closures.
 *
 * Why this file exists: the Cloud-Native Map spec says drawing rules are
 * "MapLibre style JSON, unmodified". MapLibre GL evaluates those expressions
 * itself. deck.gl has no expression language at all — it has *accessors*,
 * plain functions of a datum. So an implementation that renders overlays in
 * deck.gl has to own an expression evaluator. This is it.
 *
 * `compile()` walks the expression once and returns a closure plus two facts
 * the layer builder needs:
 *   - `zoomDependent`: the value changes with the camera, so the deck layer
 *     must be rebuilt (or its updateTriggers bumped) on viewState change.
 *   - `featureDependent`: the value varies per feature, so it must become a
 *     deck accessor rather than a constant prop.
 *
 * Anything we cannot evaluate is reported through the `onUnsupported` sink
 * and evaluates to `undefined`, which the property mapper turns into the
 * MapLibre default for that property.
 */

import { mixColor, parseColor, type Rgba } from './color.js';

/**
 * The shape an expression can read. Deliberately structural rather than
 * `GeoJSON.Feature`, so the same evaluator serves GeoJSON features, decoded
 * MVT features and plain property bags.
 */
export interface FeatureLike {
  id?: string | number;
  properties?: Record<string, unknown> | null;
  geometry?: { type: string } | null;
  /** `let`/`var` bindings, scoped to one evaluation. */
  __vars?: Record<string, unknown>;
}

export type EvalFn = (feature: FeatureLike | null, zoom: number) => unknown;

export interface Compiled {
  eval: EvalFn;
  zoomDependent: boolean;
  featureDependent: boolean;
  /** True when the input was a plain literal (not an expression at all). */
  constant: boolean;
}

export type UnsupportedSink = (operator: string, detail: string) => void;

const noop: UnsupportedSink = () => {};

/* ------------------------------------------------------------------ *
 * Geometry-type normalisation
 * ------------------------------------------------------------------ */

/** MapLibre's `geometry-type` reports the *simple* type (no Multi prefix). */
function geometryType(f: FeatureLike | null): string | undefined {
  const t = f?.geometry?.type;
  if (!t) return undefined;
  if (t === 'MultiPoint') return 'Point';
  if (t === 'MultiLineString') return 'LineString';
  if (t === 'MultiPolygon') return 'Polygon';
  return t;
}

/* ------------------------------------------------------------------ *
 * Legacy filter syntax
 * ------------------------------------------------------------------ */

const LEGACY_COMPARISON = new Set(['==', '!=', '<', '>', '<=', '>=']);
const LEGACY_ONLY = new Set(['!in', '!has', 'none']);

/**
 * MapLibre still accepts the pre-expression filter syntax, and real
 * stylesheets in the wild still use it, so a conforming reader has to too.
 * Distinguishing the two is a heuristic in MapLibre itself; this mirrors it.
 */
export function isLegacyFilter(f: unknown): boolean {
  if (!Array.isArray(f) || f.length === 0) return false;
  const op = f[0];
  if (typeof op !== 'string') return false;
  if (LEGACY_ONLY.has(op)) return true;
  if (op === 'has') return typeof f[1] === 'string';
  /*
   * `in` is the one operator both syntaxes spell with the same name and a
   * compatible arity, so MapLibre reads it by shape: it is an *expression*
   * when it has at least three elements and either the needle is not a bare
   * string (`["in", ["get", "class"], ["literal", […]]]`) or the haystack is
   * an array. Anything else is the legacy `["in", key, v1, v2, …]`. Counting
   * elements alone calls the modern three-element form legacy, and converting
   * it wraps the needle expression in another `get`, which matches nothing.
   */
  if (op === 'in') return !(f.length >= 3 && (typeof f[1] !== 'string' || Array.isArray(f[2])));
  if (LEGACY_COMPARISON.has(op)) return typeof f[1] === 'string';
  if (op === 'all' || op === 'any') return f.slice(1).some(isLegacyFilter);
  return false;
}

/** `$type` / `$id` are the legacy spellings of geometry-type / id. */
function legacyKey(key: string): unknown {
  if (key === '$type') return ['geometry-type'];
  if (key === '$id') return ['id'];
  return ['get', key];
}

/** Rewrite a legacy filter into the modern expression it means. */
export function convertLegacyFilter(f: unknown): unknown {
  if (!Array.isArray(f) || f.length === 0) return f;
  const op = f[0] as string;
  switch (op) {
    case 'all':
    case 'any':
      return [op, ...f.slice(1).map(convertLegacyFilter)];
    case 'none':
      return ['!', ['any', ...f.slice(1).map(convertLegacyFilter)]];
    case 'has':
      return f[1] === '$type' ? true : ['has', f[1]];
    case '!has':
      return f[1] === '$type' ? false : ['!', ['has', f[1]]];
    case '==':
    case '!=':
    case '<':
    case '>':
    case '<=':
    case '>=':
      return [op, legacyKey(f[1] as string), f[2]];
    case 'in':
      return ['in', legacyKey(f[1] as string), ['literal', f.slice(2)]];
    case '!in':
      return ['!', ['in', legacyKey(f[1] as string), ['literal', f.slice(2)]]];
    default:
      return f;
  }
}

/* ------------------------------------------------------------------ *
 * Interpolation
 * ------------------------------------------------------------------ */

type Interp = { kind: 'linear' | 'exponential' | 'cubic-bezier'; base: number };

function interpFactor(interp: Interp, input: number, lo: number, hi: number): number {
  if (hi === lo) return 0;
  const t = (input - lo) / (hi - lo);
  if (interp.kind === 'exponential' && interp.base !== 1) {
    const b = interp.base;
    return (Math.pow(b, input - lo) - 1) / (Math.pow(b, hi - lo) - 1);
  }
  return t;
}

function lerpValue(a: unknown, b: unknown, t: number): unknown {
  if (typeof a === 'number' && typeof b === 'number') return a + (b - a) * t;
  const ca = toRgba(a);
  const cb = toRgba(b);
  if (ca && cb) return mixColor(ca, cb, t);
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    return a.map((v, i) => (typeof v === 'number' && typeof b[i] === 'number' ? v + ((b[i] as number) - v) * t : v));
  }
  // Non-interpolatable: step to the lower stop, as MapLibre would reject this.
  return t < 1 ? a : b;
}

function toRgba(v: unknown): Rgba | null {
  if (Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number')) return v as Rgba;
  if (typeof v === 'string') return parseColor(v);
  return null;
}

/* ------------------------------------------------------------------ *
 * Compiler
 * ------------------------------------------------------------------ */

interface Flags {
  zoom: boolean;
  feature: boolean;
}

const APPROXIMATED_INTERPOLATORS = new Set(['interpolate-hcl', 'interpolate-lab']);

/** Operators we knowingly cannot evaluate outside MapLibre's renderer. */
const RENDERER_ONLY = new Set([
  'feature-state',
  'heatmap-density',
  'line-progress',
  'accumulated',
  'sky-radial-progress',
  'measure-light',
  'image',
  'resolved-locale',
  'collator',
  'within',
  'distance',
  'pitch',
  'distance-from-center',
  'config',
  'global-state'
]);

export function compile(expr: unknown, onUnsupported: UnsupportedSink = noop): Compiled {
  const flags: Flags = { zoom: false, feature: false };
  const isExpr = Array.isArray(expr) && typeof expr[0] === 'string';

  let source = expr;
  if (isLegacyFilter(expr)) source = convertLegacyFilter(expr);

  const fn = build(source, flags, onUnsupported);
  return {
    eval: fn,
    zoomDependent: flags.zoom,
    featureDependent: flags.feature,
    constant: !isExpr && !isLegacyFilter(expr)
  };
}

function build(e: unknown, flags: Flags, warn: UnsupportedSink): EvalFn {
  // Plain literals (including arrays that are not expressions, e.g. dasharray).
  if (e === null || typeof e !== 'object') return () => e;
  if (!Array.isArray(e)) {
    // A `{stops: [...]}` legacy function.
    const fnObj = e as Record<string, unknown>;
    if (Array.isArray(fnObj.stops)) return buildLegacyFunction(fnObj, flags, warn);
    return () => e;
  }
  if (typeof e[0] !== 'string') return () => e;

  const op = e[0] as string;
  const args = e.slice(1);
  const sub = (i: number): EvalFn => build(args[i], flags, warn);
  const all = (): EvalFn[] => args.map((a) => build(a, flags, warn));

  switch (op) {
    /* --- literals and lookups --- */
    case 'literal':
      return () => args[0];
    case 'get': {
      const key = sub(0);
      flags.feature = true;
      if (args.length > 1) {
        const obj = sub(1);
        return (f, z) => {
          const o = obj(f, z) as Record<string, unknown> | null;
          return o ? o[String(key(f, z))] : undefined;
        };
      }
      return (f, z) => f?.properties?.[String(key(f, z))];
    }
    case 'has': {
      const key = sub(0);
      flags.feature = true;
      if (args.length > 1) {
        const obj = sub(1);
        return (f, z) => {
          const o = obj(f, z) as Record<string, unknown> | null;
          return !!o && Object.prototype.hasOwnProperty.call(o, String(key(f, z)));
        };
      }
      return (f, z) => {
        const p = f?.properties;
        return !!p && Object.prototype.hasOwnProperty.call(p, String(key(f, z)));
      };
    }
    case 'properties':
      flags.feature = true;
      return (f) => f?.properties ?? {};
    case 'id':
      flags.feature = true;
      return (f) => f?.id;
    case 'geometry-type':
      flags.feature = true;
      return (f) => geometryType(f);
    case 'zoom':
      flags.zoom = true;
      return (_f, z) => z;

    /* --- branching --- */
    case 'case': {
      const parts = all();
      return (f, z) => {
        for (let i = 0; i + 1 < parts.length; i += 2) {
          if (truthy(parts[i]!(f, z))) return parts[i + 1]!(f, z);
        }
        return parts.length % 2 === 1 ? parts[parts.length - 1]!(f, z) : undefined;
      };
    }
    case 'match': {
      const input = sub(0);
      const fallback = args.length % 2 === 0 ? build(args[args.length - 1], flags, warn) : null;
      const cases: Array<{ labels: unknown[]; out: EvalFn }> = [];
      for (let i = 1; i + 1 < args.length; i += 2) {
        const label = args[i];
        cases.push({
          labels: Array.isArray(label) ? label : [label],
          out: build(args[i + 1], flags, warn)
        });
      }
      return (f, z) => {
        const v = input(f, z);
        for (const c of cases) if (c.labels.some((l) => l === v)) return c.out(f, z);
        return fallback ? fallback(f, z) : undefined;
      };
    }
    case 'step': {
      const input = sub(0);
      const base = sub(1);
      const stops: Array<{ at: number; out: EvalFn }> = [];
      for (let i = 2; i + 1 < args.length; i += 2) {
        stops.push({ at: Number(args[i]), out: build(args[i + 1], flags, warn) });
      }
      return (f, z) => {
        const v = Number(input(f, z));
        let out = base;
        for (const s of stops) {
          if (v >= s.at) out = s.out;
          else break;
        }
        return out(f, z);
      };
    }
    case 'interpolate':
    case 'interpolate-hcl':
    case 'interpolate-lab': {
      if (APPROXIMATED_INTERPOLATORS.has(op)) {
        warn(op, 'interpolated in sRGB instead of HCL/LAB; mid-ramp hues shift slightly');
      }
      const interpSpec = args[0];
      const interp: Interp = { kind: 'linear', base: 1 };
      if (Array.isArray(interpSpec)) {
        const k = interpSpec[0];
        if (k === 'exponential') {
          interp.kind = 'exponential';
          interp.base = Number(interpSpec[1] ?? 1);
        } else if (k === 'cubic-bezier') {
          interp.kind = 'cubic-bezier';
          warn('cubic-bezier', 'easing treated as linear between stops');
        }
      }
      const input = build(args[1], flags, warn);
      const stops: Array<{ at: number; out: EvalFn }> = [];
      for (let i = 2; i + 1 < args.length; i += 2) {
        stops.push({ at: Number(args[i]), out: build(args[i + 1], flags, warn) });
      }
      return (f, z) => {
        if (stops.length === 0) return undefined;
        const v = Number(input(f, z));
        if (!Number.isFinite(v) || v <= stops[0]!.at) return stops[0]!.out(f, z);
        const last = stops[stops.length - 1]!;
        if (v >= last.at) return last.out(f, z);
        for (let i = 0; i + 1 < stops.length; i++) {
          const a = stops[i]!;
          const b = stops[i + 1]!;
          if (v >= a.at && v < b.at) {
            return lerpValue(a.out(f, z), b.out(f, z), interpFactor(interp, v, a.at, b.at));
          }
        }
        return last.out(f, z);
      };
    }
    case 'coalesce': {
      const parts = all();
      return (f, z) => {
        for (const p of parts) {
          const v = p(f, z);
          if (v !== null && v !== undefined) return v;
        }
        return undefined;
      };
    }
    case 'let': {
      const bindings: Array<[string, EvalFn]> = [];
      for (let i = 0; i + 1 < args.length - 1; i += 2) {
        bindings.push([String(args[i]), build(args[i + 1], flags, warn)]);
      }
      const body = build(args[args.length - 1], flags, warn);
      return (f, z) => {
        const scope: Record<string, unknown> = {};
        for (const [name, v] of bindings) scope[name] = v(f, z);
        const wrapped: FeatureLike = { ...(f ?? {}), __vars: { ...f?.__vars, ...scope } };
        return body(wrapped, z);
      };
    }
    case 'var': {
      const name = String(args[0]);
      return (f) => f?.__vars?.[name];
    }

    /* --- logic --- */
    case 'all': {
      const parts = all();
      return (f, z) => parts.every((p) => truthy(p(f, z)));
    }
    case 'any': {
      const parts = all();
      return (f, z) => parts.some((p) => truthy(p(f, z)));
    }
    case '!': {
      const a = sub(0);
      return (f, z) => !truthy(a(f, z));
    }

    /* --- comparison --- */
    case '==':
    case '!=': {
      const a = sub(0);
      const b = sub(1);
      const neg = op === '!=';
      return (f, z) => {
        const eq = looseEq(a(f, z), b(f, z));
        return neg ? !eq : eq;
      };
    }
    case '<':
    case '>':
    case '<=':
    case '>=': {
      const a = sub(0);
      const b = sub(1);
      return (f, z) => {
        const x = a(f, z) as any;
        const y = b(f, z) as any;
        if (x === undefined || y === undefined || x === null || y === null) return false;
        switch (op) {
          case '<':
            return x < y;
          case '>':
            return x > y;
          case '<=':
            return x <= y;
          default:
            return x >= y;
        }
      };
    }
    case 'in': {
      const needle = sub(0);
      const hay = sub(1);
      return (f, z) => {
        const n = needle(f, z);
        const h = hay(f, z);
        if (typeof h === 'string') return typeof n === 'string' && h.includes(n);
        if (Array.isArray(h)) return h.some((v) => looseEq(v, n));
        return false;
      };
    }
    case 'index-of': {
      const needle = sub(0);
      const hay = sub(1);
      const from = args.length > 2 ? sub(2) : null;
      return (f, z) => {
        const n = needle(f, z) as any;
        const h = hay(f, z) as any;
        const start = from ? Number(from(f, z)) : 0;
        if (typeof h === 'string') return h.indexOf(String(n), start);
        if (Array.isArray(h)) return h.indexOf(n, start);
        return -1;
      };
    }
    case 'slice': {
      const inp = sub(0);
      const from = sub(1);
      const to = args.length > 2 ? sub(2) : null;
      return (f, z) => {
        const v = inp(f, z) as any;
        const a = Number(from(f, z));
        const b = to ? Number(to(f, z)) : undefined;
        return v?.slice?.(a, b);
      };
    }
    case 'length': {
      const a = sub(0);
      return (f, z) => {
        const v = a(f, z) as any;
        return typeof v === 'string' || Array.isArray(v) ? v.length : undefined;
      };
    }
    case 'at': {
      const i = sub(0);
      const arr = sub(1);
      return (f, z) => (arr(f, z) as any)?.[Number(i(f, z))];
    }

    /* --- types --- */
    case 'typeof':
      return (f, z) => jsTypeOf(sub(0)(f, z));
    case 'to-string': {
      const a = sub(0);
      return (f, z) => {
        const v = a(f, z);
        if (v === null || v === undefined) return '';
        return typeof v === 'object' ? JSON.stringify(v) : String(v);
      };
    }
    case 'to-number': {
      const parts = all();
      return (f, z) => {
        for (const p of parts) {
          const v = p(f, z);
          if (v === null || v === '') return 0;
          const n = Number(v);
          if (Number.isFinite(n)) return n;
        }
        return undefined;
      };
    }
    case 'to-boolean': {
      const a = sub(0);
      return (f, z) => truthy(a(f, z));
    }
    case 'to-color': {
      const parts = all();
      return (f, z) => {
        for (const p of parts) {
          const c = parseColor(p(f, z));
          if (c) return c;
        }
        return undefined;
      };
    }
    case 'string':
    case 'number':
    case 'boolean':
    case 'object':
    case 'array': {
      // Assertions: return the first argument of the asserted type.
      const parts = all();
      const want = op;
      return (f, z) => {
        for (const p of parts) {
          const v = p(f, z);
          if (jsTypeOf(v) === want || (want === 'array' && Array.isArray(v))) return v;
        }
        return undefined;
      };
    }
    case 'rgb':
    case 'rgba': {
      const parts = all();
      return (f, z) => {
        const n = parts.map((p) => Number(p(f, z)));
        return [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, op === 'rgba' ? (n[3] ?? 1) * 255 : 255] as Rgba;
      };
    }
    case 'to-rgba': {
      const a = sub(0);
      return (f, z) => {
        const c = parseColor(a(f, z));
        return c ? [c[0], c[1], c[2], c[3] / 255] : undefined;
      };
    }

    /* --- strings --- */
    case 'concat': {
      const parts = all();
      return (f, z) => parts.map((p) => stringify(p(f, z))).join('');
    }
    case 'downcase':
      return (f, z) => stringify(sub(0)(f, z)).toLowerCase();
    case 'upcase':
      return (f, z) => stringify(sub(0)(f, z)).toUpperCase();
    case 'format': {
      // deck.gl's TextLayer draws one string in one style. We keep the text
      // and drop the per-section formatting; see the translation-loss table.
      warn('format', 'per-section text formatting (font-scale, text-color, images) dropped; sections concatenated');
      const sections: EvalFn[] = [];
      for (let i = 0; i < args.length; i += 2) sections.push(build(args[i], flags, warn));
      return (f, z) => sections.map((p) => stringify(p(f, z))).join('');
    }
    case 'number-format': {
      warn('number-format', 'locale/currency options honoured via Intl.NumberFormat; MapLibre rounding may differ at edges');
      const a = sub(0);
      const opts = (args[1] ?? {}) as Record<string, unknown>;
      return (f, z) => {
        const v = Number(a(f, z));
        if (!Number.isFinite(v)) return '';
        try {
          return new Intl.NumberFormat(String(opts.locale ?? 'en'), {
            style: opts.currency ? 'currency' : 'decimal',
            currency: opts.currency as string | undefined,
            minimumFractionDigits: opts['min-fraction-digits'] as number | undefined,
            maximumFractionDigits: opts['max-fraction-digits'] as number | undefined
          }).format(v);
        } catch {
          return String(v);
        }
      };
    }

    /* --- maths --- */
    case '+':
    case '*': {
      const parts = all();
      const id = op === '+' ? 0 : 1;
      return (f, z) => parts.reduce((acc, p) => (op === '+' ? acc + Number(p(f, z)) : acc * Number(p(f, z))), id);
    }
    case '-': {
      const parts = all();
      if (parts.length === 1) return (f, z) => -Number(parts[0]!(f, z));
      return (f, z) => Number(parts[0]!(f, z)) - Number(parts[1]!(f, z));
    }
    case '/':
      return (f, z) => Number(sub(0)(f, z)) / Number(sub(1)(f, z));
    case '%':
      return (f, z) => Number(sub(0)(f, z)) % Number(sub(1)(f, z));
    case '^':
      return (f, z) => Math.pow(Number(sub(0)(f, z)), Number(sub(1)(f, z)));
    case 'min':
    case 'max': {
      const parts = all();
      return (f, z) => Math[op](...parts.map((p) => Number(p(f, z))));
    }
    case 'abs':
    case 'round':
    case 'floor':
    case 'ceil':
    case 'sqrt':
    case 'sin':
    case 'cos':
    case 'tan':
    case 'asin':
    case 'acos':
    case 'atan': {
      const a = sub(0);
      const mf = Math[op as 'abs'];
      return (f, z) => mf(Number(a(f, z)));
    }
    case 'ln':
      return (f, z) => Math.log(Number(sub(0)(f, z)));
    case 'log10':
      return (f, z) => Math.log10(Number(sub(0)(f, z)));
    case 'log2':
      return (f, z) => Math.log2(Number(sub(0)(f, z)));
    case 'ln2':
      return () => Math.LN2;
    case 'pi':
      return () => Math.PI;
    case 'e':
      return () => Math.E;
    case 'random': {
      warn('random', 'evaluated per accessor call; MapLibre seeds per feature so values will not match');
      return () => Math.random();
    }

    default: {
      if (RENDERER_ONLY.has(op)) {
        warn(op, 'needs MapLibre renderer state that deck.gl does not expose; evaluates to undefined');
      } else {
        warn(op, 'unknown expression operator; evaluates to undefined');
      }
      return () => undefined;
    }
  }
}

/**
 * The pre-expression `{base, stops, property, type}` function syntax.
 * Still common in published stylesheets, so a reader has to handle it.
 */
function buildLegacyFunction(
  fn: Record<string, unknown>,
  flags: Flags,
  warn: UnsupportedSink
): EvalFn {
  const stops = fn.stops as Array<[unknown, unknown]>;
  const property = fn.property as string | undefined;
  const base = Number(fn.base ?? 1);
  const kind = (fn.type as string) ?? (typeof stops[0]?.[1] === 'number' ? 'exponential' : 'interval');

  if (property) flags.feature = true;
  else flags.zoom = true;

  const input: EvalFn = property
    ? (f) => f?.properties?.[property]
    : (_f, z) => z;
  const defaultValue = fn.default;

  // A zoom-and-property function has `stops` of `[{zoom, value}, out]`.
  const zoomAndProperty = Array.isArray(stops) && stops.length > 0 && typeof stops[0]![0] === 'object';
  if (zoomAndProperty) {
    warn('legacy zoom-and-property function', 'collapsed to its property dimension at the current zoom');
    flags.zoom = true;
  }

  return (f, z) => {
    if (!Array.isArray(stops) || stops.length === 0) return defaultValue;
    const flat: Array<[number | unknown, unknown]> = zoomAndProperty
      ? stops
          .filter((s) => Number((s[0] as any).zoom) <= z)
          .map((s) => [(s[0] as any).value, s[1]])
      : stops;
    if (flat.length === 0) return defaultValue;
    const v = input(f, z);
    if (kind === 'categorical') {
      for (const [k, out] of flat) if (looseEq(k, v)) return out;
      return defaultValue;
    }
    if (kind === 'identity') return v ?? defaultValue;
    const n = Number(v);
    if (!Number.isFinite(n)) return defaultValue;
    if (n <= Number(flat[0]![0])) return flat[0]![1];
    const last = flat[flat.length - 1]!;
    if (n >= Number(last[0])) return last[1];
    for (let i = 0; i + 1 < flat.length; i++) {
      const a = flat[i]!;
      const b = flat[i + 1]!;
      const lo = Number(a[0]);
      const hi = Number(b[0]);
      if (n >= lo && n < hi) {
        if (kind === 'interval') return a[1];
        return lerpValue(a[1], b[1], interpFactor({ kind: 'exponential', base }, n, lo, hi));
      }
    }
    return last[1];
  };
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function truthy(v: unknown): boolean {
  return v !== false && v !== null && v !== undefined && v !== 0 && v !== '' && !Number.isNaN(v as number);
}

/** MapLibre `==` is strict except that it compares numbers and strings by value. */
function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  return false;
}

function stringify(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v) || typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function jsTypeOf(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  const t = typeof v;
  return t === 'object' ? 'object' : t;
}
