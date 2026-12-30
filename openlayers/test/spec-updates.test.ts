import { test } from 'node:test';
import assert from 'node:assert/strict';
import MouseWheelZoom from 'ol/interaction/MouseWheelZoom.js';
import DragPan from 'ol/interaction/DragPan.js';
import DragRotate from 'ol/interaction/DragRotate.js';
import PinchZoom from 'ol/interaction/PinchZoom.js';
import PinchRotate from 'ol/interaction/PinchRotate.js';
import KeyboardPan from 'ol/interaction/KeyboardPan.js';
import KeyboardZoom from 'ol/interaction/KeyboardZoom.js';
import DoubleClickZoom from 'ol/interaction/DoubleClickZoom.js';
import { normalizePopupFields } from '../src/popup.js';
import { interactionField, interactionActive } from '../src/interaction.js';
import { projectionCode } from '../src/projection.js';
import { exportMapDocument } from '../src/export.js';
import { buildSourceLayer } from '../src/sources/index.js';
import type { MapDocument } from '../src/types.js';

// --- popup.trigger legacy alias -> popup/tooltip ---

test('normalizePopupFields: trigger:"hover" reads as a tooltip (legacy alias), popup dropped', () => {
  const { popup, tooltip } = normalizePopupFields({ popup: { attributes: ['name'], trigger: 'hover' } });
  assert.equal(popup, undefined);
  assert.deepEqual(tooltip, { attributes: ['name'] });
});

test('normalizePopupFields: trigger:"click" is just a popup, trigger stripped', () => {
  const { popup, tooltip } = normalizePopupFields({ popup: { attributes: ['a', 'b'], trigger: 'click' } });
  assert.deepEqual(popup, { attributes: ['a', 'b'] });
  assert.equal(tooltip, undefined);
});

test('normalizePopupFields: explicit tooltip wins over a legacy hover popup', () => {
  const { popup, tooltip } = normalizePopupFields({
    popup: { attributes: ['legacy'], trigger: 'hover' },
    tooltip: { attributes: ['name'] },
  });
  assert.equal(popup, undefined);
  assert.deepEqual(tooltip, { attributes: ['name'] });
});

test('normalizePopupFields: popup + tooltip pass through untouched (hover name, click details)', () => {
  const { popup, tooltip } = normalizePopupFields({
    popup: { attributes: ['name', 'details'] },
    tooltip: { attributes: ['name'] },
  });
  assert.deepEqual(popup, { attributes: ['name', 'details'] });
  assert.deepEqual(tooltip, { attributes: ['name'] });
});

// --- interaction object -> OL interaction classes ---

test('interactionField maps each spec field to its OL interaction class', () => {
  assert.equal(interactionField(new MouseWheelZoom()), 'scroll_zoom');
  assert.equal(interactionField(new DragPan()), 'drag_pan');
  assert.equal(interactionField(new DragRotate()), 'drag_rotate');
  assert.equal(interactionField(new PinchZoom()), 'touch_zoom');
  assert.equal(interactionField(new PinchRotate()), 'touch_rotate');
  assert.equal(interactionField(new KeyboardPan()), 'keyboard');
  assert.equal(interactionField(new KeyboardZoom()), 'keyboard');
});

test('interactionField leaves OL interactions the spec does not name alone', () => {
  assert.equal(interactionField(new DoubleClickZoom()), undefined);
});

test('interactionActive: every spec field defaults to true; false deactivates; ungoverned stays undefined', () => {
  const wheel = new MouseWheelZoom();
  assert.equal(interactionActive(wheel, undefined), true);
  assert.equal(interactionActive(wheel, {}), true);
  assert.equal(interactionActive(wheel, { scroll_zoom: false }), false);
  assert.equal(interactionActive(wheel, { drag_pan: false }), true);
  assert.equal(interactionActive(new KeyboardPan(), { keyboard: false }), false);
  assert.equal(interactionActive(new DoubleClickZoom(), { scroll_zoom: false }), undefined);
});

// --- projection: string | object, 102100 alias ---

test('projectionCode handles the string form, the object form, and defaults', () => {
  assert.equal(projectionCode(undefined), 'EPSG:3857');
  assert.equal(projectionCode('EPSG:4326'), 'EPSG:4326');
  assert.equal(projectionCode({ code: 'EPSG:28992', def: '+proj=sterea ...' }), 'EPSG:28992');
});

test('projectionCode reads 102100 as EPSG:3857 per spec', () => {
  assert.equal(projectionCode('EPSG:102100'), 'EPSG:3857');
  assert.equal(projectionCode('ESRI:102100'), 'EPSG:3857');
  assert.equal(projectionCode('102100'), 'EPSG:3857');
  assert.equal(projectionCode({ code: 'EPSG:102100' }), 'EPSG:3857');
});

// --- local source: skip with the file name ---

test('a local source throws with the file name, so the layer is skipped with it as the reason', async () => {
  await assert.rejects(
    () => buildSourceLayer({ type: 'local', name: 'rivers.shp', media_type: 'application/octet-stream' }, { projection: 'EPSG:3857' }),
    /rivers\.shp/,
  );
});

// --- export: never write the legacy spellings ---

function doc(extra: Partial<MapDocument> = {}): MapDocument {
  return {
    map_version: '0.1.0',
    type: 'Map',
    title: 'Test Map',
    layers: [{ id: 'a', source: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } }],
    ...extra,
  };
}

test('exportMapDocument migrates extent.minzoom/maxzoom to zoom_range and never writes the old spelling', () => {
  const out = exportMapDocument(doc({ extent: { bbox: [0, 0, 1, 1], minzoom: 5, maxzoom: 15 } }));
  assert.deepEqual(out.extent!.zoom_range, [5, 15]);
  assert.equal('minzoom' in out.extent!, false);
  assert.equal('maxzoom' in out.extent!, false);
});

test('exportMapDocument: a one-sided legacy bound fills the other end from the schema bounds (0/24)', () => {
  const out = exportMapDocument(doc({ extent: { maxzoom: 12 } }));
  assert.deepEqual(out.extent!.zoom_range, [0, 12]);
});

test('exportMapDocument: zoom_range wins when both spellings are present; legacy fields still removed', () => {
  const out = exportMapDocument(doc({ extent: { zoom_range: [2, 10], minzoom: 5, maxzoom: 15 } }));
  assert.deepEqual(out.extent!.zoom_range, [2, 10]);
  assert.equal('minzoom' in out.extent!, false);
});

test('exportMapDocument never writes popup.trigger: hover becomes a tooltip, click is stripped', () => {
  const input = doc();
  input.layers!.push(
    { id: 'hover', source: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } }, popup: { attributes: ['name'], trigger: 'hover' } },
    { id: 'click', source: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } }, popup: { attributes: ['name'], trigger: 'click' } },
  );
  const out = exportMapDocument(input);
  const hover = out.layers!.find((l) => l.id === 'hover')!;
  const click = out.layers!.find((l) => l.id === 'click')!;
  assert.equal(hover.popup, undefined);
  assert.deepEqual(hover.tooltip, { attributes: ['name'] });
  assert.deepEqual(click.popup, { attributes: ['name'] });
  assert.equal(JSON.stringify(out).includes('"trigger"'), false);
});

test('exportMapDocument keeps new optional fields intact (style_spec, interaction, auth, purpose, parent, values)', () => {
  const input = doc({
    style_spec: { dialect: 'maplibre' },
    interaction: { scroll_zoom: false },
    groups: [{ id: 'child', parent: 'root' }, { id: 'root' }],
  });
  input.layers![0].source = {
    type: 'xyz',
    href: 'https://tiles.example.com/{z}/{x}/{y}.webp',
    auth: { scheme: 'query-param', name: 'api_key' },
    crs: 'EPSG:3857',
    purpose: 'primary',
  };
  input.layers![0].legend = {
    field: 'state',
    entries: [{ label: 'CA + OR', symbol: { type: 'fill', color: '#f00' }, values: ['CA', 'OR'] }],
  };
  const out = exportMapDocument(input);
  assert.deepEqual(out.style_spec, { dialect: 'maplibre' });
  assert.deepEqual(out.interaction, { scroll_zoom: false });
  assert.deepEqual(out.groups, [{ id: 'child', parent: 'root' }, { id: 'root' }]);
  assert.deepEqual((out.layers![0].source as { auth?: unknown }).auth, { scheme: 'query-param', name: 'api_key' });
  assert.deepEqual(out.layers![0].legend!.entries[0].values, ['CA', 'OR']);
});
