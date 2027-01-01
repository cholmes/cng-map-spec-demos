/**
 * Fly-to on document switch: `applyView` flies the camera from the current
 * view to the new document's view (pan for the whole duration, zoom dip
 * out-and-in alongside — OL's "flying to a location" recipe), but only when
 * a document was already showing; the first application, `animate: false`,
 * and a barely-moving view all jump. The animation itself is visual; what
 * is unit-tested here is the decision (jump vs fly), the starting camera,
 * and the flight plan's keyframes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import View from 'ol/View.js';
import type OlMap from 'ol/Map.js';
import { fromLonLat, transformExtent } from 'ol/proj.js';
import { applyView, flyToPlan } from '../src/view.js';
import type { MapDocument } from '../src/types.js';

function doc(view: MapDocument['view']): MapDocument {
  return { map_version: '0.1.0', type: 'Map', title: 'T', view, layers: [] };
}

/** The slice of `ol/Map` that `applyView` touches, with a real current View. */
function fakeMap(current: View | undefined, previousDocLoaded: boolean) {
  let applied: View | undefined;
  const props: Record<string, unknown> = previousDocLoaded ? { 'cng-doc': doc({ center: [0, 0], zoom: 2 }) } : {};
  const map = {
    getSize: () => [800, 600],
    getView: current ? () => current : undefined,
    setView: (v: View) => {
      applied = v;
    },
    set: (k: string, v: unknown) => {
      props[k] = v;
    },
    get: (k: string) => props[k],
  } as unknown as OlMap;
  return { map, appliedView: () => applied };
}

/** Record `View#animate` calls instead of running them (no rAF in Node). */
function recordAnimate(t: { after: (fn: () => void) => void }): Array<unknown[]> {
  const calls: Array<unknown[]> = [];
  const original = View.prototype.animate;
  View.prototype.animate = function (...args: unknown[]) {
    calls.push(args);
  } as typeof View.prototype.animate;
  t.after(() => {
    View.prototype.animate = original;
  });
  return calls;
}

test('switching documents flies: starts at the old camera and animates pan + zoom dip to the target', (t) => {
  const calls = recordAnimate(t);
  const current = new View({ center: fromLonLat([0, 0]), zoom: 10 });
  const { map, appliedView } = fakeMap(current, true);

  applyView(map, doc({ center: [10, 45], zoom: 8 }));

  const view = appliedView()!;
  // The new view is installed holding the *old* camera, so the flight (and
  // the new layers' loading) starts from where the user was.
  assert.deepEqual(view.getCenter(), current.getCenter());
  assert.equal(view.getZoom(), 10);
  // Two parallel animate calls: the pan (center for the whole duration) and
  // the chained zoom dip-then-in ending at the target zoom.
  assert.equal(calls.length, 2);
  const [pan, zoomChain] = calls as Array<Array<{ center?: number[]; zoom?: number; duration: number }>>;
  assert.deepEqual(pan[0].center, fromLonLat([10, 45]));
  assert.equal(zoomChain.length, 2);
  assert.ok(zoomChain[0].zoom! < 8, `dip zoom ${zoomChain[0].zoom} should be below the target zoom`);
  assert.equal(zoomChain[1].zoom, 8);
  assert.equal(pan[0].duration, zoomChain[0].duration + zoomChain[1].duration);
});

test('the first document jumps straight to its view', (t) => {
  const calls = recordAnimate(t);
  const { map, appliedView } = fakeMap(new View({ center: [0, 0], zoom: 2 }), false);

  applyView(map, doc({ center: [10, 45], zoom: 8 }));

  assert.equal(calls.length, 0);
  assert.deepEqual(appliedView()!.getCenter(), fromLonLat([10, 45]));
  assert.equal(appliedView()!.getZoom(), 8);
});

test('animate: false jumps even when switching documents', (t) => {
  const calls = recordAnimate(t);
  const { map, appliedView } = fakeMap(new View({ center: fromLonLat([0, 0]), zoom: 10 }), true);

  applyView(map, doc({ center: [10, 45], zoom: 8 }), { animate: false });

  assert.equal(calls.length, 0);
  assert.equal(appliedView()!.getZoom(), 8);
});

test('a view that barely moves jumps instead of animating', (t) => {
  const calls = recordAnimate(t);
  const { map, appliedView } = fakeMap(new View({ center: fromLonLat([10, 45]), zoom: 8 }), true);

  applyView(map, doc({ center: [10, 45], zoom: 8.1 }));

  assert.equal(calls.length, 0);
  assert.equal(appliedView()!.getZoom(), 8.1);
});

test('a bbox view flies to the fitted camera, not the raw bbox', (t) => {
  const calls = recordAnimate(t);
  const { map, appliedView } = fakeMap(new View({ center: fromLonLat([0, 0]), zoom: 10 }), true);

  applyView(map, doc({ bbox: [5, 40, 15, 50] }));

  assert.equal(calls.length, 2);
  // Flight starts from the old camera; the fitted target center is the
  // bbox middle, carried in the pan keyframe.
  assert.deepEqual(appliedView()!.getCenter(), fromLonLat([0, 0]));
  const pan = (calls[0] as Array<{ center: number[] }>)[0];
  // What a plain fit of the same bbox would choose (the mercator midpoint,
  // not fromLonLat of the geographic midpoint).
  const scratch = new View({ center: [0, 0], zoom: 2 });
  scratch.fit(transformExtent([5, 40, 15, 50], 'EPSG:4326', 'EPSG:3857'), { size: [800, 600], padding: [20, 20, 20, 20] });
  assert.deepEqual(pan.center, scratch.getCenter());
});

test('flyToPlan dips far enough to see both endpoints of a long move, within duration bounds', () => {
  const view = new View({ center: fromLonLat([0, 0]), zoom: 12 });
  const plan = flyToPlan(
    view,
    { center: fromLonLat([0, 0]), zoom: 12 },
    { center: fromLonLat([120, 10]), zoom: 11 },
    800,
  );
  assert.ok(plan.dipZoom < 5, `a cross-world move should dip to a world-ish zoom, got ${plan.dipZoom}`);
  assert.ok(plan.dipZoom >= view.getMinZoom());
  assert.ok(plan.duration >= 800 && plan.duration <= 2500);
});

test('flyToPlan keeps the dip at the lower endpoint for a short move', () => {
  const view = new View({ center: fromLonLat([0, 0]), zoom: 12 });
  const from = { center: fromLonLat([10, 45]), zoom: 12 };
  const target = { center: fromLonLat([10.001, 45.001]), zoom: 9 };
  const plan = flyToPlan(view, from, target, 800);
  assert.equal(plan.dipZoom, 9);
});
