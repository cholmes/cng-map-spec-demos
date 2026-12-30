// The app: a gallery of maps, and one map open at a time.

import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { GeocoderControl } from '@cngeo/maplibre';
import { Geocoder, DEFAULT_INDEX_URL } from '@cngeo/geocoder-core';
import {
  applyExclusiveToggle,
  blankMap,
  buildRenderPlan,
  forkMap,
  layerForLocalFile,
  linkRel,
  localWarning,
  parseMapDocument,
  provideLocalFile,
  refFor,
  refreshUses,
  sourceTypeForFilename,
  type Layer,
  type MapDocument,
  type RenderPlan,
  type Slot,
} from '@cng-map-remix/map-doc';
import { MapEngine, type LayerStatus } from './engine.ts';
import { createPanel, effectiveStyleLayers } from './ui/panel.ts';
import { createStyleEditor } from './ui/style-editor.ts';
import { createBasemapPicker } from './ui/basemap-picker.ts';
import { openAddLayerDialog } from './ui/add-layer.ts';
import { renderGallery } from './ui/gallery.ts';
import { openCatalogDialog, openLineageDialog, openMetadataDialog, openShareDialog, openUrlDialog } from './ui/dialogs.ts';
import { deleteMap, fetchMap, gallery, isSample, loadMap, saveMap } from './store.ts';
import { readRoute, setRoute, unpackFromHash } from './share.ts';
import { byId, clear, h, richText, toast } from './dom.ts';
import { fetchStyleDoc } from './engine.ts';
import './style.css';

const DROPPABLE = '.geojson, .json, .fgb, .parquet, .geoparquet, .pmtiles, .tif, .tiff';

interface Session {
  doc: MapDocument;
  retrievedFrom?: string;
  dirty: boolean;
  /** Set when the open map is a bundled sample, so Save makes a copy. */
  fromSample: boolean;
}

let session: Session | null = null;
let engine: MapEngine | null = null;
let plan: RenderPlan | null = null;
let statuses = new Map<string, LayerStatus>();
let panel: ReturnType<typeof createPanel> | null = null;
let basemapPicker: ReturnType<typeof createBasemapPicker> | null = null;
const openStyleEditors = new Set<string>();
let popup: maplibregl.Popup | null = null;

const appEl = (): HTMLElement => byId('app');

// --- rendering -------------------------------------------------------------

function layerIds(doc: MapDocument): Set<string> {
  const ids = new Set<string>();
  if (doc.basemap) ids.add(doc.basemap.id);
  for (const layer of doc.layers ?? []) ids.add(layer.id);
  return ids;
}

function touch(): void {
  if (!session) return;
  session.dirty = true;
  session.doc.updated = new Date().toISOString();
  const status = document.querySelector('.topbar-dirty');
  if (status) status.textContent = 'unsaved changes';
}

async function rerender(): Promise<void> {
  if (!session || !engine) return;
  session.doc = refreshUses(session.doc);
  plan = buildRenderPlan(session.doc);
  await engine.render(session.doc);
  plan = buildRenderPlan(session.doc);
  refreshPanel();
  basemapPicker?.refresh(session.doc.basemap);
}

function refreshPanel(): void {
  if (!session || !plan || !panel) return;
  panel.render(session.doc, plan, statuses);
  renderLegend();
}

function renderLegend(): void {
  if (!session || !plan) return;
  const host = document.querySelector('.legend-host');
  if (!host) return;
  clear(host);
  const visible = new Set(plan.entries.filter((e) => e.visible).map((e) => e.layer.id));
  const legends: { title?: string; entries: { label: string; symbol: Record<string, unknown> }[] }[] = [];
  if (session.doc.legend) legends.push(session.doc.legend as never);
  for (const entry of plan.entries) {
    if (entry.layer.legend && visible.has(entry.layer.id)) legends.push(entry.layer.legend as never);
  }
  if (!legends.length) return;
  host.append(
    h('div', { class: 'legend' },
      ...legends.flatMap((legend) => [
        legend.title ? h('h4', { class: 'legend-title', text: legend.title }) : false,
        h('ul', { class: 'legend-entries' }, ...legend.entries.map((entry) => h('li', {}, symbolSwatch(entry.symbol), h('span', { text: entry.label })))),
      ]),
    ),
  );
}

function symbolSwatch(symbol: Record<string, unknown>): HTMLElement {
  const type = String(symbol['type']);
  const color = String(symbol['color'] ?? '#888');
  if (type === 'fill') return h('span', { class: 'swatch swatch-fill', style: { background: color, borderColor: String(symbol['outline'] ?? color) } });
  if (type === 'line') return h('span', { class: 'swatch swatch-line', style: { background: color, height: `${Number(symbol['width'] ?? 2)}px` } });
  if (type === 'circle') {
    const radius = Number(symbol['radius'] ?? 5);
    return h('span', { class: 'swatch swatch-circle', style: { background: color, width: `${radius * 2}px`, height: `${radius * 2}px`, borderColor: String(symbol['outline'] ?? '#fff') } });
  }
  if (type === 'gradient') {
    const stops = (symbol['stops'] as { color: string }[]) ?? [];
    return h('span', { class: 'swatch swatch-gradient', style: { background: `linear-gradient(90deg, ${stops.map((s) => s.color).join(', ')})` } });
  }
  if (type === 'image') return h('img', { class: 'swatch swatch-image', src: String(symbol['href']), alt: '' });
  return h('span', { class: 'swatch' });
}

// --- the map view ----------------------------------------------------------

function openMapView(): void {
  if (!session) return;
  const doc = session.doc;
  const derivedFrom = linkRel(doc, 'derived_from');

  const mapHost = h('div', { class: 'map-host', id: 'map' });
  const legendHost = h('div', { class: 'legend-host' });
  const warningsHost = h('div', { class: 'warnings-host' });
  const sidebar = h('aside', { class: 'sidebar' });
  const dirty = h('span', { class: 'topbar-dirty', text: session.dirty ? 'unsaved changes' : '' });

  const titleButton = h('button', { class: 'topbar-title', type: 'button', title: 'Edit the map’s title and description', on: { click: () => openMetadataDialog(session!.doc, (patch) => {
    Object.assign(session!.doc, patch);
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete session!.doc[key];
    titleButton.replaceChildren(h('strong', { text: session!.doc.title }), h('span', { class: 'topbar-sub', text: session!.doc.description?.split('\n')[0] ?? 'Add a description' }));
    touch();
  }) } },
    h('strong', { text: doc.title }),
    h('span', { class: 'topbar-sub', text: doc.description?.split('\n')[0] ?? 'Add a description' }),
  );

  appEl().replaceChildren(
    h('div', { class: 'map-layout' },
      h('header', { class: 'topbar' },
        h('button', { class: 'button button-ghost', text: '← Gallery', on: { click: () => void leaveMap() } }),
        titleButton,
        derivedFrom
          ? h('button', { class: 'chip chip-fork chip-button', title: `Forked from ${derivedFrom.href}`, on: { click: () => openLineageDialog(session!.doc, (url) => void openFromUrl(url)) } },
              `forked from ${derivedFrom.title ?? shortUrl(derivedFrom.href)}`,
            )
          : false,
        dirty,
        h('div', { class: 'topbar-actions' },
          h('button', { class: 'button', text: 'Lineage', on: { click: () => openLineageDialog(session!.doc, (url) => void openFromUrl(url)) } }),
          h('button', { class: 'button', text: 'Fork', title: 'Copy this map, recording where it came from', on: { click: () => void forkCurrent() } }),
          h('button', { class: 'button', text: 'Share', on: { click: () => void openShareDialog(session!.doc, session!.retrievedFrom) } }),
          h('button', { class: 'button button-primary', text: 'Save', on: { click: () => saveCurrent() } }),
        ),
      ),
      h('div', { class: 'map-body' },
        h('div', { class: 'map-pane' }, mapHost, legendHost, warningsHost, h('div', { class: 'drop-hint', text: `Drop a file to add it as a layer (${DROPPABLE})` })),
        sidebar,
      ),
    ),
  );

  panel = createPanel({
    onToggle: (id, visible) => {
      if (!plan || !session) return;
      for (const change of applyExclusiveToggle(plan, id, visible)) {
        const layer = (session.doc.layers ?? []).find((l) => l.id === change.id);
        if (layer) layer.visible = change.visible;
        engine?.setVisible(change.id, change.visible);
      }
      plan = buildRenderPlan(session.doc);
      touch();
      refreshPanel();
    },
    onOpacity: (id, opacity) => {
      const layer = (session?.doc.layers ?? []).find((l) => l.id === id);
      if (layer) layer.opacity = opacity;
      engine?.setOpacity(id, opacity);
      touch();
    },
    onRemove: (id) => {
      if (!session) return;
      session.doc.layers = (session.doc.layers ?? []).filter((l) => l.id !== id);
      openStyleEditors.delete(id);
      statuses.delete(id);
      touch();
      void rerender();
    },
    onMove: (id, direction) => {
      if (!session) return;
      const layers = session.doc.layers ?? [];
      const at = layers.findIndex((l) => l.id === id);
      const to = at + direction;
      if (at < 0 || to < 0 || to >= layers.length) return;
      const [moved] = layers.splice(at, 1);
      if (moved) layers.splice(to, 0, moved);
      touch();
      void rerender();
    },
    onSlot: (id, slot: Slot) => {
      const layer = (session?.doc.layers ?? []).find((l) => l.id === id);
      if (!layer) return;
      if (slot === 'below-labels') delete layer.slot;
      else layer.slot = slot;
      touch();
      void rerender();
    },
    onZoomTo: (id) => engine?.fitLayer(id),
    onEditStyle: (id) => void toggleStyleEditor(id),
    onAddLayer: () => openAddLayerDialog(layerIds(session!.doc), (layer) => addLayers([layer])),
    onAddFromCatalog: () => openCatalogDialog(layerIds(session!.doc), (layers) => addLayers(layers)),
  });

  basemapPicker = createBasemapPicker({
    current: doc.basemap,
    onPick: (layer) => {
      if (!session) return;
      if (layer) session.doc.basemap = layer;
      else delete session.doc.basemap;
      touch();
      void rerender();
    },
  });

  sidebar.append(basemapPicker.el, panel.el, viewCard(), aboutCard());

  engine = new MapEngine(mapHost, {
    onStatus: (next) => {
      statuses = next;
      refreshPanel();
      for (const id of openStyleEditors) void refreshStyleEditor(id);
    },
    onWarnings: (warnings) => {
      clear(warningsHost);
      if (!warnings.length) return;
      warningsHost.append(h('div', { class: 'warnings' }, ...warnings.map((w) => h('p', { text: w }))));
    },
    onViewChange: (view) => {
      const readout = document.querySelector('.view-readout');
      if (readout) readout.textContent = `${view.center[0].toFixed(4)}, ${view.center[1].toFixed(4)} · z${view.zoom.toFixed(2)}`;
    },
    onFeatureClick: (layer, properties, lngLat) => showPopup(layer, properties, lngLat),
  });

  attachGeocoder(engine);
  attachDropZone(mapHost);
  void rerender();
}

function shortUrl(href: string): string {
  try {
    const url = new URL(href);
    return `${url.host}${url.pathname.length > 24 ? `…${url.pathname.slice(-20)}` : url.pathname}`;
  } catch {
    return href;
  }
}

function viewCard(): HTMLElement {
  const readout = h('code', { class: 'view-readout', text: '—' });
  return h('section', { class: 'panel-card' },
    h('header', { class: 'panel-card-head' }, h('h3', { text: 'View and limits' }), h('span', { class: 'panel-card-hint', text: 'Where the map opens' })),
    h('div', { class: 'view-card' },
      h('div', { class: 'field-inline' }, h('span', { class: 'field-label', text: 'Now at' }), readout),
      h('div', { class: 'button-row' },
        h('button', { class: 'button button-small', text: 'Set opening view', title: 'Write the current camera into the document’s `view`', on: { click: () => {
          if (!session || !engine) return;
          const center = engine.map.getCenter();
          session.doc.view = {
            center: [Number(center.lng.toFixed(6)), Number(center.lat.toFixed(6))],
            zoom: Number(engine.map.getZoom().toFixed(2)),
            ...(engine.map.getBearing() ? { bearing: Number(engine.map.getBearing().toFixed(1)) } : {}),
            ...(engine.map.getPitch() ? { pitch: Number(engine.map.getPitch().toFixed(1)) } : {}),
          };
          touch();
          toast('Opening view set.');
        } } }),
        h('button', { class: 'button button-small', text: 'Lock extent here', title: 'Use the current view as the furthest a reader can roam', on: { click: () => {
          if (!session || !engine) return;
          const bounds = engine.map.getBounds();
          session.doc.extent = {
            bbox: [Number(bounds.getWest().toFixed(5)), Number(bounds.getSouth().toFixed(5)), Number(bounds.getEast().toFixed(5)), Number(bounds.getNorth().toFixed(5))],
            minzoom: Math.max(0, Math.floor(engine.map.getZoom() - 3)),
            maxzoom: Math.min(24, Math.ceil(engine.map.getZoom() + 6)),
          };
          touch();
          void rerender();
          toast('Extent locked to this view.');
        } } }),
        h('button', { class: 'button button-small', text: 'Clear extent', on: { click: () => {
          if (!session) return;
          delete session.doc.extent;
          touch();
          void rerender();
        } } }),
      ),
    ),
  );
}

function aboutCard(): HTMLElement {
  return h('section', { class: 'panel-card panel-card-quiet' },
    h('details', {},
      h('summary', { text: 'What this app is' }),
      h('div', { class: 'prose' },
        richText(
          'A second, independent client for the Cloud-Native Map spec, written from the spec text alone. The map you are looking at **is** the document: every change here is a change to one JSON file you can download, fork, or publish in a STAC catalog.\n\nLayers are drawn by `@cngeo/maplibre`’s headless `LayerManager`; the panel, the style editor and the basemap picker are this app’s own.',
        ),
      ),
    ),
  );
}

// --- popups ----------------------------------------------------------------

function showPopup(layer: Layer, properties: Record<string, unknown>, lngLat: [number, number]): void {
  if (!engine) return;
  popup?.remove();
  const attributes = layer.popup?.attributes ?? [];
  const rows = attributes
    .filter((name) => properties[name] !== undefined && properties[name] !== null && properties[name] !== '')
    .map((name) => h('div', { class: 'popup-row' }, h('dt', { text: name }), h('dd', { text: String(properties[name]) })));
  const body = h('div', { class: 'popup' },
    h('h4', { text: layer.title ?? layer.id }),
    rows.length ? h('dl', { class: 'popup-rows' }, ...rows) : h('p', { class: 'muted', text: 'None of the named attributes are set on this feature.' }),
  );
  popup = new maplibregl.Popup({ closeButton: true, maxWidth: '320px' }).setLngLat(lngLat).setDOMContent(body).addTo(engine.map);
}

// --- style editor ----------------------------------------------------------

async function toggleStyleEditor(id: string): Promise<void> {
  if (!panel) return;
  if (openStyleEditors.has(id)) {
    openStyleEditors.delete(id);
    panel.mountStyleEditor(id, null);
    return;
  }
  openStyleEditors.add(id);
  await refreshStyleEditor(id);
}

const editorHandles = new Map<string, ReturnType<typeof createStyleEditor>>();

async function refreshStyleEditor(id: string): Promise<void> {
  if (!session || !panel || !openStyleEditors.has(id)) return;
  const layer = (session.doc.layers ?? []).find((l) => l.id === id);
  if (!layer) return;
  const effective = effectiveStyleLayers(layer, statuses.get(id));
  let referenced: typeof effective = [];
  if (layer.style?.href) {
    try {
      const sheet = (await fetchStyleDoc(layer.style.href)) as { layers?: unknown };
      referenced = Array.isArray(sheet.layers) ? (sheet.layers as typeof effective) : [];
    } catch {
      referenced = [];
    }
  }
  const existing = editorHandles.get(id);
  if (existing) {
    existing.setEffective(effective);
    return;
  }
  const handle = createStyleEditor({
    layer,
    effective,
    referenced,
    onChange: (style) => {
      if (style) layer.style = style;
      else delete layer.style;
      touch();
      void engine?.reloadLayer(id);
    },
  });
  editorHandles.set(id, handle);
  panel.mountStyleEditor(id, handle.el);
}

// --- layers in ---------------------------------------------------------------

function addLayers(layers: Layer[]): void {
  if (!session || !layers.length) return;
  session.doc.layers = [...(session.doc.layers ?? []), ...layers];
  touch();
  void rerender().then(() => {
    const last = layers[layers.length - 1];
    if (last) panel?.expand(last.id);
    toast(`Added ${layers.length} layer${layers.length === 1 ? '' : 's'}.`);
  });
}

function attachDropZone(host: HTMLElement): void {
  const pane = host.parentElement;
  if (!pane) return;
  const show = (on: boolean): void => {
    pane.classList.toggle('is-dropping', on);
  };
  pane.addEventListener('dragover', (event) => {
    event.preventDefault();
    show(true);
  });
  pane.addEventListener('dragleave', (event) => {
    if (event.target === pane) show(false);
  });
  pane.addEventListener('drop', (event) => {
    event.preventDefault();
    show(false);
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length) void acceptFiles(files);
  });
}

async function acceptFiles(files: File[]): Promise<void> {
  const added: Layer[] = [];
  for (const file of files) {
    // A dropped map document opens, rather than becoming a layer.
    if (/\.map\.json$/i.test(file.name)) {
      try {
        const { doc } = parseMapDocument(await file.text());
        openDoc(doc, undefined, false);
        toast(`Opened ${file.name}. Its relative references have no base, so any that are relative will not resolve.`, 'info', 9000);
        return;
      } catch (cause) {
        toast(`${file.name} is not a map document: ${(cause as Error).message}`, 'error', 9000);
        continue;
      }
    }
    const type = sourceTypeForFilename(file.name);
    if (!type) {
      toast(`This app does not know what to do with ${file.name}.`, 'warn');
      continue;
    }
    if (type === 'cog') {
      toast(`${file.name} is a GeoTIFF. The COG renderer reads files over http(s) only, so a local one cannot be drawn yet — upload it somewhere and add it by URL.`, 'warn', 11000);
      continue;
    }
    const ref = refFor(file.name);
    provideLocalFile(ref, file);
    if (type === 'geojson') {
      try {
        const data = JSON.parse(await file.text()) as Record<string, unknown>;
        added.push(layerForLocalFile(file.name, 'geojson', ref, data));
        continue;
      } catch (cause) {
        toast(`${file.name} is not JSON: ${(cause as Error).message}`, 'error');
        continue;
      }
    }
    added.push(layerForLocalFile(file.name, type, ref));
  }
  if (!added.length) return;
  addLayers(added);
  const warning = localWarning(added);
  if (warning) toast(warning, 'warn', 11000);
}

// --- geocoder --------------------------------------------------------------

function attachGeocoder(instance: MapEngine): void {
  try {
    const geocoder = new Geocoder({ indexUrl: DEFAULT_INDEX_URL });
    const control = new GeocoderControl({ geocoder, placeholder: 'Find a place…', fitBounds: true, outline: { lineColor: '#2b6cb0', fillOpacity: 0.08 } });
    instance.map.on('load', () => {
      try {
        instance.map.addControl(control as never, 'top-left');
      } catch (cause) {
        console.warn('geocoder control could not be added', cause);
      }
    });
  } catch (cause) {
    console.warn('geocoder unavailable', cause);
  }
}

// --- session -----------------------------------------------------------------

function openDoc(doc: MapDocument, retrievedFrom: string | undefined, fromSample: boolean): void {
  engine?.destroy();
  engine = null;
  statuses = new Map();
  openStyleEditors.clear();
  editorHandles.clear();
  session = { doc, dirty: false, fromSample, ...(retrievedFrom ? { retrievedFrom } : {}) };
  openMapView();
}

function saveCurrent(): void {
  if (!session) return;
  if (session.fromSample) {
    session.doc.id = `${String(session.doc.id ?? 'map')}-copy-${Math.random().toString(36).slice(2, 6)}`;
    session.doc.title = `${session.doc.title} (my copy)`;
    session.fromSample = false;
  }
  saveMap(session.doc, session.retrievedFrom);
  session.dirty = false;
  const status = document.querySelector('.topbar-dirty');
  if (status) status.textContent = 'saved';
  toast('Saved to this browser.');
  openMapView();
}

async function forkCurrent(): Promise<void> {
  if (!session) return;
  const forked = forkMap(session.doc, { ...(session.retrievedFrom ? { retrievedFrom: session.retrievedFrom } : {}) });
  saveMap(forked);
  const recorded = Boolean(linkRel(forked, 'derived_from'));
  openDoc(forked, undefined, false);
  setRoute({ storedId: forked.id as string }, true);
  toast(
    recorded
      ? 'Forked. The chip in the top bar links back to the original.'
      : 'Forked — but this map has no URL of its own, and the spec can only express lineage as a `derived_from` link to one. Publish the original and fork it again to record where this came from.',
    recorded ? 'info' : 'warn',
    recorded ? 6000 : 12000,
  );
}

async function openFromUrl(url: string): Promise<void> {
  try {
    const { doc, retrievedFrom, warnings } = await fetchMap(url);
    openDoc(doc, retrievedFrom, false);
    setRoute({ mapUrl: url }, true);
    if (warnings.length) toast(`Opened with ${warnings.length} warning${warnings.length === 1 ? '' : 's'}: ${warnings[0] as string}`, 'warn', 10000);
  } catch (cause) {
    toast(`Could not open that map: ${(cause as Error).message}`, 'error', 10000);
  }
}

async function leaveMap(): Promise<void> {
  if (session?.dirty && !confirm('This map has unsaved changes. Leave anyway?')) return;
  engine?.destroy();
  engine = null;
  session = null;
  setRoute({}, false);
  showGallery();
}

function showGallery(): void {
  renderGallery(appEl(), gallery(), {
    onOpen: (id) => {
      const stored = loadMap(id);
      if (!stored) return;
      openDoc(structuredClone(stored.doc), stored.retrievedFrom, isSample(id));
      setRoute({ storedId: id }, false);
    },
    onFork: (id) => {
      const stored = loadMap(id);
      if (!stored) return;
      const forked = forkMap(stored.doc, { ...(stored.retrievedFrom ? { retrievedFrom: stored.retrievedFrom } : {}) });
      saveMap(forked);
      openDoc(forked, undefined, false);
      setRoute({ storedId: forked.id as string }, false);
    },
    onDelete: (id) => {
      if (!confirm('Delete this map from this browser?')) return;
      deleteMap(id);
      showGallery();
    },
    onNew: () => {
      const doc = blankMap('Untitled map');
      doc.basemap = {
        id: 'basemap',
        title: 'Portolan Light',
        source: { type: 'maplibre-style', href: 'https://tiles.portolan-sdi.org/basemaps/styles/portolan-light.json' },
        attribution: '© OpenStreetMap contributors · Protomaps',
      };
      saveMap(doc);
      openDoc(doc, undefined, false);
      setRoute({ storedId: doc.id as string }, false);
    },
    onOpenUrl: () => openUrlDialog((url) => void openFromUrl(url)),
  });
}

async function boot(): Promise<void> {
  const route = readRoute();
  if (route.mapUrl) {
    showGallery();
    await openFromUrl(route.mapUrl);
    return;
  }
  if (route.packed) {
    showGallery();
    try {
      const { doc } = parseMapDocument(await unpackFromHash(route.packed));
      openDoc(doc, undefined, false);
    } catch (cause) {
      toast(`That shared link could not be opened: ${(cause as Error).message}`, 'error', 10000);
    }
    return;
  }
  if (route.storedId) {
    const stored = loadMap(route.storedId);
    if (stored) {
      openDoc(structuredClone(stored.doc), stored.retrievedFrom, isSample(route.storedId));
      return;
    }
  }
  showGallery();
}

window.addEventListener('popstate', () => void boot());
void boot();
