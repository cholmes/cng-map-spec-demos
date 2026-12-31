// Runs the cng-map-spec behavioral conformance suite against this package.
//
// The suite lives in the spec repository (conformance/, with the assertion
// contract in its README). Point CNG_MAP_SPEC at a checkout; without one the
// suite reports itself as not run rather than failing.
//
// Everything below the "checks" banner is the contract as written. Above it is
// the adapter: how THIS client answers the three questions a runner asks —
// what is each layer's status, where does the camera open, and which style
// layers did a Layer Object expand to.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  absolutizeMap,
  bindStyleLayers,
  buildRenderPlan,
  defaultPortrayal,
  labelBoundary,
  layerAsDelivered,
  layerState,
  mergeStyle,
  normalizeMapDocument,
  resolveStyle,
  styleApplies,
  validateMapDocument,
} from '../src/index.ts';
import type { Layer, MapDocument, StyleLayer } from '../src/index.ts';
import type { PlanEntry, RenderPlan } from '../src/render-plan.ts';

const SPEC_REPO = process.env['CNG_MAP_SPEC'] ?? '/Users/cholmes/repos/cng-map-spec';
const SUITE = join(SPEC_REPO, 'conformance');

/** The capability tags this client claims. See the suite README. */
const TAGS = new Set([
  'all',
  'gl-style-clients',
  'whole-style-clients',
  'interleaving-clients',
  'unified-portrayal-clients',
  'flat-stylesheet-clients',
  'limit-enforcing-clients',
  'legacy-alias-clients',
  'non-wms-clients',
]);

/** Source types this client reads natively. */
const READS = new Set(['geojson', 'geoparquet', 'flatgeobuf', 'pmtiles', 'tilejson', 'xyz', 'ogc-tiles', 'cog']);

type Unknown = Record<string, any>;
type Expectation = { status?: string; reason_contains?: string[]; applies?: string };
type Check = Unknown;

const readJSON = (file: string): any => JSON.parse(readFileSync(file, 'utf8'));
const applies = (check: { applies?: string }): boolean =>
  (check.applies ?? 'all').split(',').every((tag) => TAGS.has(tag.trim()));

// --- adapter ---------------------------------------------------------------

/**
 * What the app would learn about a layer once it tried to draw it. map-doc
 * takes this as input on purpose — `layerState` reports, it does not probe —
 * so a runner has to state the client's capabilities here.
 */
function outcomeFor(entry: PlanEntry, dir: string): Unknown {
  const layer = entry.layer;
  const source = layer.source as Unknown;
  if (source.type === 'local') {
    return { status: 'skipped', message: `Not drawn: ${source['name']} is a file this document does not carry.` };
  }
  if (source.type === 'maplibre-style') {
    // A flat renderer cannot host a second whole stylesheet. Architectural.
    return { status: 'skipped', message: 'Not drawn: this client cannot host a second whole stylesheet as an overlay.' };
  }
  const { delivery } = layerAsDelivered(layer, (candidate) => READS.has((candidate as Unknown).type));
  if (!delivery) {
    return { status: 'skipped', message: `Not drawn: this client does not read a "${source.type}" source.` };
  }
  const chosen = delivery.source as Unknown;
  if (!READS.has(chosen.type)) {
    return { status: 'skipped', message: `Not drawn: this client does not read a "${chosen.type}" source.` };
  }
  // "For a tiled vector source with no style and no source_layers there is
  // nothing to default to."
  const tiled = !['geojson', 'geoparquet', 'flatgeobuf'].includes(chosen.type);
  if (tiled && styleApplies(chosen as any) && !layer.style && !chosen['source_layers']) {
    return {
      status: 'skipped',
      message: 'Not drawn: a tiled vector source with no style and no source_layers names nothing to draw.',
    };
  }
  // "Clients SHOULD report how many of the stylesheet's layers the
  // restriction left unbound" — drawn, but less than the stylesheet promised,
  // so the reader learns it was `source_layers` and not the style.
  const { bound, styleLayers } = bindingFor(entry, dir);
  const unbound =
    bound.restrictionUnbound > 0
      ? { message: `source_layers left ${bound.restrictionUnbound} of the stylesheet's ${styleLayers.length} layers unbound.` }
      : {};
  if (delivery.canonical) return { status: 'ready', ...unbound };
  return { status: 'ready', deliveredAs: chosen.type, deliveredPurpose: delivery.purpose, ...unbound };
}

/** The binding this client would compute for one document layer. */
function bindingFor(entry: PlanEntry, dir: string): { bound: ReturnType<typeof bindStyleLayers>; styleLayers: StyleLayer[] } {
  const layer = entry.layer;
  const href = layer.style?.href;
  const styleDoc = href && !/^[a-z]+:/i.test(href) ? readJSON(join(dir, href)) : undefined;
  const resolved = resolveStyle(layer.style, styleDoc, href);
  let styleLayers = resolved.layers;
  if (!styleLayers.length) {
    const names = (layer.source as Unknown)['source_layers'] as string[] | undefined;
    styleLayers = names?.length
      ? names.flatMap((name) => defaultPortrayal(`${layer.id}-${name}`, name))
      : defaultPortrayal(layer.id);
  }
  const features = ['geojson', 'geoparquet', 'flatgeobuf'].includes((layer.source as Unknown).type);
  const available = features
    ? undefined
    : styleLayers.map((l) => (typeof l['source-layer'] === 'string' ? (l['source-layer'] as string) : '')).filter(Boolean);
  const bound = bindStyleLayers(styleLayers, {
    ...(available ? { availableSourceLayers: available } : {}),
    ...(Array.isArray((layer.source as Unknown)['source_layers'])
      ? { restrictTo: (layer.source as Unknown)['source_layers'] as string[] }
      : {}),
  });
  return { bound, styleLayers };
}

/** The style layers one document layer expanded to, in order. */
function styleLayersOf(entry: PlanEntry, dir: string): StyleLayer[] {
  const { bound } = bindingFor(entry, dir);
  return mergeStyle(entry.layer, bound.layers, { sourceId: entry.layer.id, opacity: entry.opacity }).layers;
}

/**
 * The whole style, for the cross-layer checks: the basemap's layers with each
 * overlay spliced in at the label boundary this package locates.
 */
function wholeStyle(plan: RenderPlan, dir: string): StyleLayer[] {
  const basemapHref = plan.basemap?.source?.href;
  const basemapLayers: StyleLayer[] =
    basemapHref && !/^[a-z]+:/i.test(basemapHref)
      ? (readJSON(join(dir, basemapHref)).layers as StyleLayer[])
      : [];
  const below = plan.below.flatMap((entry) => styleLayersOf(entry, dir));
  const above = plan.above.flatMap((entry) => styleLayersOf(entry, dir));
  const at = labelBoundary(basemapLayers);
  return [...basemapLayers.slice(0, at), ...below, ...basemapLayers.slice(at), ...above];
}

/** The URL this client would request for the delivery it chose. */
function sourceUrlOf(doc: MapDocument, layerId: string): string {
  const absolute = absolutizeMap(doc);
  const layer = (absolute.layers ?? []).find((l) => l.id === layerId);
  if (!layer) return '';
  const { delivery } = layerAsDelivered(layer, (candidate) => READS.has((candidate as Unknown).type));
  const source = (delivery?.source ?? layer.source) as Unknown;
  return String(source['href'] ?? '');
}

// --- checks: the contract --------------------------------------------------

const matches = (actual: { status: string; reason?: string }, want: Expectation): boolean => {
  if (want.status && actual.status !== want.status) return false;
  const reason = (actual.reason ?? '').toLowerCase();
  return (want.reason_contains ?? []).every((part) => reason.includes(part.toLowerCase()));
};

/**
 * A token matches a style layer whose id is the token, or ends with a
 * separator followed by it. Suffix matching only, so `default-fill` does not
 * match `default-fill-outline`.
 */
const resolveStyleLayer = (layers: StyleLayer[], token: string): StyleLayer[] =>
  layers.filter((l) => l.id === token || [':', '/', '-', '_'].some((sep) => l.id.endsWith(sep + token)));

function pointer(value: unknown, ptr: string): unknown {
  let node: any = value;
  for (const raw of ptr.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object' || !(key in node)) return undefined;
    node = node[key];
  }
  return node;
}

function runStyleCheck(check: Check, layers: StyleLayer[], all: StyleLayer[], where: string): void {
  const found = check['style_layer'] ? resolveStyleLayer(layers, check['style_layer']) : [];
  const one = (): StyleLayer => {
    assert.equal(found.length, 1, `${where}: ${check['style_layer']} resolves to exactly one style layer, got ${found.map((l) => l.id).join(', ') || 'none'}`);
    return found[0]!;
  };
  switch (check['check']) {
    case 'style_layer_present':
      assert.equal(found.length, 1, `${where}: ${check['style_layer']} is present`);
      break;
    case 'style_layer_absent':
      assert.equal(found.length, 0, `${where}: ${check['style_layer']} is absent, got ${found.map((l) => l.id).join(', ')}`);
      break;
    case 'style_layer_count':
      assert.equal(layers.length, check['count'], `${where}: expanded style layers (${layers.map((l) => l.id).join(', ')})`);
      break;
    case 'style_layer_value':
      assert.deepEqual(pointer(one(), check['pointer']), check['equals'], `${where}: ${check['style_layer']}${check['pointer']}`);
      break;
    case 'style_layer_pointer_absent':
      assert.equal(pointer(one(), check['pointer']), undefined, `${where}: ${check['style_layer']}${check['pointer']} is deleted`);
      break;
    case 'style_layer_immediately_before': {
      assert.ok(layers.length > 0, `${where}: the layer drew something`);
      const target = resolveStyleLayer(all, check['before']);
      assert.equal(target.length, 1, `${where}: ${check['before']} resolves once`);
      const ids = all.map((l) => l.id);
      const boundary = ids.indexOf(target[0]!.id);
      const last = ids.indexOf(layers[layers.length - 1]!.id);
      assert.equal(last, boundary - 1, `${where}: last overlay style layer sits directly before ${check['before']}`);
      break;
    }
    default:
      throw new Error(`unknown style check: ${check['check']}`);
  }
}

const near = (actual: number, want: number, tol: number, what: string): void => {
  assert.ok(Math.abs(actual - want) <= tol, `${what}: ${actual} is not within ${tol} of ${want}`);
};

// --- the suite -------------------------------------------------------------

const suiteExists = existsSync(join(SUITE, 'index.json'));
const index = suiteExists ? readJSON(join(SUITE, 'index.json')) : { cases: [] };
const skipped: string[] = [];

test('the conformance suite is present', { skip: suiteExists ? false : `no suite at ${SUITE}` }, () => {
  assert.ok(index.cases.length > 0, 'the suite has cases');
});

for (const entry of index.cases as { case: string; title: string }[]) {
  const dir = join(SUITE, 'cases', entry.case);
  const expected = suiteExists ? readJSON(join(dir, 'expected.json')) : { expect: {} };

  test(`${entry.case}: ${expected.title ?? ''}`, { skip: suiteExists ? false : 'no suite' }, () => {
    const raw = readJSON(join(dir, 'document.map.json'));
    const validation = validateMapDocument(raw);
    // A client MUST NOT refuse to open a document over a source type it does
    // not know, so validity is recorded and reading continues.
    const doc = normalizeMapDocument(structuredClone(raw) as MapDocument);
    const plan = buildRenderPlan(doc);
    const want = expected.expect as Unknown;
    const where = entry.case;

    const statuses = (plan.warnings ?? []).map((reason) => ({ status: 'approximated', reason }));
    if (!validation.valid) {
      statuses.push({
        status: 'approximated',
        reason: `The document is not valid: ${validation.errors.map((e) => e.message).join(' ')}`,
      });
    }

    // layer statuses
    for (const [layerId, rawWant] of Object.entries((want['layers'] ?? {}) as Record<string, Expectation | Expectation[]>)) {
      const planEntry = plan.entries.find((e) => e.layer.id === layerId);
      assert.ok(planEntry, `${where}: layer ${layerId} is reported`);
      const state = layerState(plan, planEntry, outcomeFor(planEntry, dir) as any);
      const actual = { status: state.kind, reason: [state.text, state.detail].filter(Boolean).join(' ') };
      const options = (Array.isArray(rawWant) ? rawWant : [rawWant]).filter(applies);
      if (!options.length) {
        skipped.push(`${where}/layers/${layerId}`);
        continue;
      }
      assert.ok(
        options.some((option) => matches(actual, option)),
        `${where}: layer ${layerId} is ${actual.status} "${actual.reason}", wanted ${JSON.stringify(options)}`,
      );
    }

    // map-level statuses
    for (const option of (want['map_status'] ?? []) as Expectation[]) {
      if (!applies(option)) {
        skipped.push(`${where}/map_status`);
        continue;
      }
      assert.ok(
        statuses.some((s) => matches(s, option)),
        `${where}: a map status matching ${JSON.stringify(option)} among ${JSON.stringify(statuses)}`,
      );
    }
    for (const option of (want['map_status_absent'] ?? []) as Expectation[]) {
      if (!applies(option)) continue;
      assert.deepEqual(
        statuses.filter((s) => matches(s, option)),
        [],
        `${where}: no map status matching ${JSON.stringify(option)}`,
      );
    }

    // style facts
    const styleChecks = ((want['style'] ?? []) as Check[]).filter((c) => {
      if (applies(c)) return true;
      skipped.push(`${where}/style/${c['check']}`);
      return false;
    });
    if (styleChecks.length) {
      const all = wholeStyle(plan, dir);
      for (const check of styleChecks) {
        const planEntry = plan.entries.find((e) => e.layer.id === check['layer']);
        assert.ok(planEntry, `${where}: layer ${check['layer']} exists`);
        runStyleCheck(check, styleLayersOf(planEntry, dir), all, where);
      }
    }

    // resolved delivery URLs
    for (const check of (want['sources'] ?? []) as Check[]) {
      if (!applies(check)) {
        skipped.push(`${where}/sources/${check['check']}`);
        continue;
      }
      const url = sourceUrlOf(doc, check['layer']);
      if (check['check'] === 'source_url_contains') {
        assert.ok(url.includes(check['value']), `${where}: ${check['layer']} source url "${url}" contains "${check['value']}"`);
      } else if (check['check'] === 'source_url_not_contains') {
        assert.ok(!url.includes(check['value']), `${where}: ${check['layer']} source url "${url}" does not contain "${check['value']}"`);
      } else {
        throw new Error(`unknown source check: ${check['check']}`);
      }
    }

    // camera
    const view = want['view'] as Unknown | undefined;
    if (view) {
      if (view['center_near']) {
        const [lon, lat, tol] = view['center_near'] as number[];
        near(plan.view.center[0], lon!, tol!, `${where}: centre longitude`);
        near(plan.view.center[1], lat!, tol!, `${where}: centre latitude`);
      }
      if (view['zoom_near']) {
        const [zoom, tol] = view['zoom_near'] as number[];
        near(plan.view.zoom, zoom!, tol!, `${where}: zoom`);
      }
      if (view['bearing_near']) {
        const [bearing, tol] = view['bearing_near'] as number[];
        near(plan.view.bearing ?? 0, bearing!, tol!, `${where}: bearing`);
      }
      if (view['pitch_near']) {
        const [pitch, tol] = view['pitch_near'] as number[];
        near(plan.view.pitch ?? 0, pitch!, tol!, `${where}: pitch`);
      }
      // bbox_within is for camera-bbox-clients; this one reports centre+zoom.
      if (view['bbox_within']) skipped.push(`${where}/view/bbox_within`);
    }

    // navigation limits
    const limits = want['limits'] as Check | undefined;
    if (limits) {
      if (applies(limits)) {
        if (limits['min_zoom'] !== undefined) {
          assert.equal(plan.minZoom, limits['min_zoom'], `${where}: min zoom, inclusive`);
        }
        if (limits['max_zoom'] !== undefined) {
          assert.equal(plan.maxZoom, limits['max_zoom'], `${where}: max zoom, inclusive`);
        }
      } else {
        skipped.push(`${where}/limits`);
      }
    }
  });
}

test('checks skipped by capability tag', { skip: suiteExists ? false : 'no suite' }, () => {
  // Skipping is not passing: the suite README asks a runner to say what it
  // never exercised.
  console.info(`conformance: ${skipped.length} checks skipped by tag${skipped.length ? `: ${skipped.join(', ')}` : ''}`);
  assert.ok(true);
});

export type { Layer };
