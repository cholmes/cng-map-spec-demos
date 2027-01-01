/**
 * `applyMapDocument` end-to-end checks that need no DOM: the map-level
 * reports (`view.pitch` once, never per layer) and the reports a
 * basemap-less document does *not* owe (`slot` degradation).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type OlMap from 'ol/Map.js';
import type BaseLayer from 'ol/layer/Base.js';
import { applyMapDocument } from '../src/applyMapDocument.js';
import { resolveBasemap } from '../src/basemap.js';
import type { MapDocument } from '../src/types.js';

/**
 * A stand-in for `ol/Map` covering exactly what `applyMapDocument`
 * touches — layers, view, interactions, properties — so the algorithm can
 * run under `node --test` without a document or a canvas.
 */
function fakeMap(): OlMap {
  const layers: BaseLayer[] = [];
  const props: Record<string, unknown> = {};
  return {
    getLayers: () => ({
      clear: () => {
        layers.length = 0;
      },
      getArray: () => layers,
    }),
    addLayer: (layer: BaseLayer) => {
      layers.push(layer);
    },
    getInteractions: () => ({ forEach: () => undefined }),
    setView: () => undefined,
    getSize: () => [800, 600],
    set: (key: string, value: unknown) => {
      props[key] = value;
    },
    get: (key: string) => props[key],
  } as unknown as OlMap;
}

function points(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    source: { type: 'geojson' as const, data: { type: 'FeatureCollection' as const, features: [] } },
    ...extra,
  };
}

function doc(extra: Partial<MapDocument> = {}): MapDocument {
  return {
    map_version: '0.1.0',
    type: 'Map',
    title: 'Test Map',
    view: { center: [0, 0], zoom: 3 },
    layers: [points('a'), points('b'), points('c')],
    ...extra,
  };
}

// --- "No basemap, nothing to report" ---

test('resolveBasemap reports no degraded placement when the document has no basemap', async () => {
  const result = await resolveBasemap(undefined, undefined, 'EPSG:3857');
  assert.deepEqual(result.layers, []);
  assert.equal(result.placementDegraded, undefined);
  assert.deepEqual(result.warnings, []);
});

test('a basemap-less map never reports slot degraded, however many below-labels overlays it has', async () => {
  const result = await applyMapDocument(
    fakeMap(),
    doc({ layers: [points('a'), points('b', { slot: 'below-labels' }), points('c', { slot: 'above-labels' })] }),
  );
  // "With no `basemap` in the document there are no labels for
  // `below-labels` to be below", so nothing is lost and nothing is owed.
  assert.equal(result.warnings.join(' ').includes('could not be honoured'), false);
  assert.equal(result.warnings.join(' ').includes('below-labels'), false);
  assert.deepEqual(
    result.statuses.map((s) => s.status),
    ['loaded', 'loaded', 'loaded'],
  );
});

// --- view.pitch: approximated once, at map level ---

test('a non-zero view.pitch is reported approximated once, at map level, not per layer', async () => {
  const result = await applyMapDocument(fakeMap(), doc({ view: { center: [0, 0], zoom: 3, pitch: 45 } }));
  const pitchReports = result.statuses.filter((s) => (s.reason ?? '').includes('view.pitch'));
  assert.equal(pitchReports.length, 1, 'once for the map, not once per layer');
  assert.equal(pitchReports[0].layerId, undefined, 'map level: no layerId to hang it on');
  assert.equal(pitchReports[0].status, 'approximated');
  assert.match(pitchReports[0].reason!, /45°/);
  assert.deepEqual(
    result.statuses.filter((s) => s.layerId).map((s) => s.status),
    ['loaded', 'loaded', 'loaded'],
    'the three layers are untouched by the pitch report',
  );
});

test('a zero or absent pitch is not reported at all', async () => {
  for (const view of [{ center: [0, 0] as [number, number], zoom: 3 }, { center: [0, 0] as [number, number], zoom: 3, pitch: 0 }]) {
    const result = await applyMapDocument(fakeMap(), doc({ view }));
    assert.equal(result.statuses.some((s) => (s.reason ?? '').includes('view.pitch')), false);
  }
});

// --- extension declarations: note the official ones we do not implement ---

const extUri = (name: string) => `https://cholmes.github.io/cng-map-spec/extensions/${name}/schema.json`;

test('a declared official extension this client does not implement is a map-level approximated note', async () => {
  const result = await applyMapDocument(
    fakeMap(),
    doc({ extensions: [extUri('provenance'), extUri('maplibre')] }),
  );
  const notes = result.statuses.filter((s) => (s.reason ?? '').includes('extension'));
  assert.equal(notes.length, 2);
  for (const n of notes) {
    assert.equal(n.layerId, undefined, 'map level: no layerId');
    assert.equal(n.status, 'approximated');
  }
  assert.match(notes[0].reason!, /"provenance"/);
  assert.match(notes[1].reason!, /"maplibre"/);
  assert.equal(result.warnings.filter((w) => w.includes('does not implement')).length, 2);
});

test('implemented official extensions and vendor extensions draw no note', async () => {
  const result = await applyMapDocument(
    fakeMap(),
    doc({
      extensions: [
        extUri('styles'),
        extUri('legends'),
        extUri('popups'),
        extUri('groups'),
        extUri('projections'),
        extUri('alternates'),
        extUri('ogc-services'),
        extUri('controls'),
        'https://example.com/acme/schema.json',
      ],
    }),
  );
  assert.equal(result.statuses.some((s) => (s.reason ?? '').includes('does not implement')), false);
});
