import Map from 'ol/Map.js';
import View from 'ol/View.js';
import 'ol/ol.css';
import type BaseLayer from 'ol/layer/Base.js';
import {
  applyMapDocument,
  wirePopups,
  getLegendPanels,
  setExclusiveLayer,
  getCurrentView,
  exportMapDocument,
  serializeMapDocument,
  slugifyTitle,
  parseMapDocument,
  type LegendPanel,
  type GroupObject,
  type MapDocument,
} from '../src/index.js';

interface ExampleEntry {
  group: string;
  label: string;
  path: string;
}

// Vendored from the cng-map-spec repo by scripts/sync-examples.mjs — the
// 'Samples' group is the spec's samples/ directory (every URL real and
// link-checked), the teaching group is its examples/ directory (deliberate
// placeholder URLs). Edit the documents there, not in demo/examples/.
const examples: ExampleEntry[] = [
  { group: 'Samples (real data)', label: 'Jamaica, on paper (built in GeoLibre, remixed)', path: 'https://cholmes.github.io/cng-map-spec-demos/paper-final.map.json' },
  { group: 'Samples (real data)', label: 'simple.map.json (All The Places cafes)', path: './examples/simple.map.json' },
  { group: 'Samples (real data)', label: 'Hurricane Melissa (groups, COG, alternates)', path: './examples/hurricane-melissa.map.json' },
  { group: 'Samples (real data)', label: 'maplibre-extension.map.json (maplibre: fields ignored)', path: './examples/maplibre-extension.map.json' },
  { group: 'Samples (real data)', label: 'Store locators (PMTiles + hosted style + provenance)', path: './examples/store-locators.map.json' },
  { group: 'Samples (real data)', label: 'US counties (FlatGeobuf, inline style)', path: './examples/us-counties.map.json' },
  { group: 'Samples (real data)', label: 'Sentinel-2 COG (true colour, nodata)', path: './examples/sentinel-2-cog.map.json' },
  { group: 'Samples (real data)', label: 'Italy orthophotos (exclusive group, tilejson)', path: './examples/italy-orthophotos.map.json' },
  { group: 'Samples (real data)', label: 'COG, client-side (bidx/rescale/resampling)', path: './examples/cog-rescale.map.json' },
  { group: 'Samples (real data)', label: 'OGC API - Tiles, vector (ldproxy Zoomstack)', path: './examples/ogc-api-tiles.map.json' },
  { group: 'Samples (real data)', label: 'WMS + WMTS (exclusive group, slot)', path: './examples/wms-wmts.map.json' },
  { group: 'Samples (real data)', label: 'FlatGeobuf + GeoParquet', path: './examples/vector-files.map.json' },
  { group: 'Samples (real data)', label: 'PMTiles vector (288MB archive, range requests)', path: './examples/nz-buildings-pmtiles.map.json' },
  { group: 'Samples (real data)', label: 'Alternate deliveries (deliberate 404 primary falls back)', path: './examples/source-alternates.map.json' },
  { group: 'Teaching documents (placeholder URLs)', label: 'remix.map.json (nothing renders by design)', path: './examples/remix.map.json' },
];

const map = new Map({
  target: 'map',
  view: new View({ center: [0, 0], zoom: 2 }),
});

wirePopups(map);
map.on('moveend', renderLegend); // zoom/pan can change minzoom/maxzoom-driven visibility

const selectEl = document.getElementById('example-select') as HTMLSelectElement;
const metaEl = document.getElementById('doc-meta')!;
const warningsEl = document.getElementById('warnings')!;
const switcherEl = document.getElementById('layer-switcher')!;
const legendEl = document.getElementById('legend-panel')!;

let groupedByGroup: Record<string, ExampleEntry[]> = {};
for (const ex of examples) (groupedByGroup[ex.group] ??= []).push(ex);
for (const [group, entries] of Object.entries(groupedByGroup)) {
  const optgroup = document.createElement('optgroup');
  optgroup.label = group;
  for (const ex of entries) {
    const option = document.createElement('option');
    option.value = ex.path;
    option.textContent = ex.label;
    optgroup.appendChild(option);
  }
  selectEl.appendChild(optgroup);
}

selectEl.addEventListener('change', () => loadExample(selectEl.value));

// --- Mobile bottom sheet ---

const sidebarEl = document.getElementById('sidebar')!;
const sidebarBarEl = document.getElementById('sidebar-bar')!;
const sheetToggleEl = document.getElementById('sheet-toggle') as HTMLButtonElement;

sidebarBarEl.addEventListener('click', () => {
  const expanded = sidebarEl.classList.toggle('expanded');
  sheetToggleEl.setAttribute('aria-expanded', String(expanded));
  sheetToggleEl.innerHTML = expanded ? '&#9660;' : '&#9650;';
});

// --- Import / Export ---

// `Map` is the OL map class here, so use the global explicitly.
const importedDocs = new globalThis.Map<string, MapDocument>();
let importedCount = 0;
let importedOptgroup: HTMLOptGroupElement | undefined;

const importBtn = document.getElementById('import-btn') as HTMLButtonElement;
const exportBtn = document.getElementById('export-btn') as HTMLButtonElement;
const importFileEl = document.getElementById('import-file') as HTMLInputElement;

importBtn.addEventListener('click', () => importFileEl.click());
importFileEl.addEventListener('change', () => {
  const file = importFileEl.files?.[0];
  if (file) importFile(file);
  importFileEl.value = '';
});

document.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('drag-over');
});
document.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) document.body.classList.remove('drag-over');
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('drag-over');
  const file = e.dataTransfer?.files?.[0];
  if (file) importFile(file);
});

async function importFile(file: File): Promise<void> {
  let doc: MapDocument;
  try {
    doc = parseMapDocument(await file.text());
  } catch (err) {
    warningsEl.textContent = (err as Error).message;
    return;
  }
  const key = `imported:${++importedCount}`;
  importedDocs.set(key, doc);
  if (!importedOptgroup) {
    importedOptgroup = document.createElement('optgroup');
    importedOptgroup.label = 'Imported';
    selectEl.appendChild(importedOptgroup);
  }
  const option = document.createElement('option');
  option.value = key;
  option.textContent = `(imported) ${doc.title ?? file.name}`;
  importedOptgroup.appendChild(option);
  selectEl.value = key;
  await loadExample(key);
}

exportBtn.addEventListener('click', () => {
  const doc = map.get('cng-doc') as MapDocument | undefined;
  if (!doc) {
    warningsEl.textContent = 'nothing loaded to export';
    return;
  }
  const visibility: Record<string, boolean> = {};
  for (const layer of map.getLayers().getArray()) {
    const id = layer.get('cng-id');
    if (id !== undefined) visibility[id] = layer.getVisible();
  }
  // Re-saving to a new location absolutizes every relative reference
  // against the document's own base, per the spec's General rules.
  const exported = exportMapDocument(doc, {
    view: getCurrentView(map),
    visibility,
    baseUrl: map.get('cng-base-url'),
  });
  const blob = new Blob([serializeMapDocument(exported)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${slugifyTitle(exported.title)}.map.json`;
  a.click();
  URL.revokeObjectURL(url);
});

// Loads are serialised and stamped: switching the dropdown mid-load must
// neither let the older load's layers/description land after the newer
// one's (the stale-description bug), nor leave a superseded document's
// tiles fetching.
let loadGeneration = 0;
let loadChain: Promise<void> = Promise.resolve();

function loadExample(pathOrKey: string): Promise<void> {
  const mine = ++loadGeneration;
  loadChain = loadChain.then(() => (mine === loadGeneration ? doLoadExample(pathOrKey) : undefined));
  return loadChain;
}

async function doLoadExample(pathOrKey: string): Promise<void> {
  warningsEl.textContent = '';
  switcherEl.innerHTML = '';
  legendEl.innerHTML = '';
  metaEl.innerHTML = '<em>Loading&hellip;</em>';

  try {
    const imported = importedDocs.get(pathOrKey);
    const result = await applyMapDocument(map, imported ?? pathOrKey);
    map.set('cng-base-url', result.baseUrl);
    renderMeta(result.doc);
    renderWarnings(result.warnings, result.skippedLayerIds);
    renderSwitcher(result.doc);
    renderLegend();
  } catch (err) {
    // applyMapDocument rejects before it touches the map, so clear the
    // previous document's layers ourselves: otherwise they keep rendering
    // (and keep fetching tiles) under the newly selected entry's name.
    map.getLayers().clear();
    map.set('cng-doc', undefined);
    metaEl.textContent = '';
    warningsEl.textContent = `Failed to load: ${(err as Error).message}`;
  }
}

function renderMeta(doc: MapDocument): void {
  const parts = [`<strong>${escapeHtml(doc.title)}</strong>`];
  if (doc.description) parts.push(`<div>${escapeHtml(doc.description)}</div>`);
  if (doc.attribution) parts.push(`<div style="color:#777">${escapeHtml(doc.attribution)}</div>`);
  if (doc.thumbnail) parts.push(`<div style="color:#999">(has a thumbnail field, not rendered here)</div>`);
  metaEl.innerHTML = parts.join('');
}

function renderWarnings(warnings: string[], skippedLayerIds: string[]): void {
  if (!warnings.length) {
    warningsEl.textContent = '';
    return;
  }
  const lines = warnings.map((w) => `\u2022 ${w}`);
  if (skippedLayerIds.length) lines.unshift(`Skipped layers: ${skippedLayerIds.join(', ')}`);
  warningsEl.textContent = lines.join('\n');
}

function renderSwitcher(doc: MapDocument): void {
  switcherEl.innerHTML = '';
  const groups: GroupObject[] = doc.groups ?? [];
  const allLayers = map.getLayers().getArray();
  const groupedLayerIds = new Set<string>();

  for (const group of groups) {
    const members = allLayers.filter((l) => l.get('cng-group') === group.id);
    if (!members.length) continue;
    members.forEach((l) => groupedLayerIds.add(l.get('cng-id')));

    const box = document.createElement('div');
    box.className = 'group-box';
    const titleEl = document.createElement('div');
    titleEl.className = 'group-title';
    titleEl.textContent = `${group.title ?? group.id} ${group.visibility_mode === 'exclusive' ? '(pick one)' : ''}`;
    box.appendChild(titleEl);

    for (const layer of members) {
      box.appendChild(
        buildLayerRow(layer, group.visibility_mode === 'exclusive' ? `group-${group.id}` : undefined, () => {
          if (group.visibility_mode === 'exclusive') {
            setExclusiveLayer(map, group.id, layer.getVisible() ? layer.get('cng-id') : undefined);
          }
        }),
      );
    }
    switcherEl.appendChild(box);
  }

  // Ungrouped overlay layers, top-most first (conventional per spec UI section).
  const overlayLayers = (doc.layers ?? [])
    .map((l) => allLayers.find((ol) => ol.get('cng-id') === l.id))
    .filter((l): l is BaseLayer => !!l && !groupedLayerIds.has(l.get('cng-id')))
    .reverse();
  for (const layer of overlayLayers) {
    switcherEl.appendChild(buildLayerRow(layer));
  }
}

function buildLayerRow(layer: BaseLayer, radioName?: string, onChange?: () => void): HTMLElement {
  const row = document.createElement('div');
  row.className = 'layer-row';
  const input = document.createElement('input');
  input.type = radioName ? 'radio' : 'checkbox';
  if (radioName) input.name = radioName;
  const id = `layer-${layer.get('cng-id')}`;
  input.id = id;
  input.checked = layer.getVisible();
  input.addEventListener('change', () => {
    layer.setVisible(input.checked);
    onChange?.();
    renderLegend();
  });
  const label = document.createElement('label');
  label.htmlFor = id;
  label.textContent = layer.get('cng-title') ?? layer.get('cng-id');
  row.appendChild(input);
  row.appendChild(label);
  return row;
}

function renderLegend(): void {
  const doc = map.get('cng-doc') as MapDocument | undefined;
  if (!doc) return;
  const panels = getLegendPanels(map, doc);
  legendEl.innerHTML = '';
  for (const panel of panels) legendEl.appendChild(renderLegendPanel(panel));
}

function renderLegendPanel(panel: LegendPanel): HTMLElement {
  const box = document.createElement('div');
  box.className = 'legend-group';
  const title = document.createElement('div');
  title.className = 'legend-title';
  title.textContent = panel.legend.title ?? panel.layerTitle ?? 'Legend';
  box.appendChild(title);
  for (const entry of panel.legend.entries) {
    const row = document.createElement('div');
    row.className = 'legend-entry';
    row.appendChild(renderSwatch(entry.symbol));
    const label = document.createElement('span');
    label.textContent = entry.label;
    row.appendChild(label);
    box.appendChild(row);
  }
  return box;
}

function renderSwatch(symbol: LegendPanel['legend']['entries'][number]['symbol']): HTMLElement {
  const swatch = document.createElement('span');
  swatch.className = 'legend-swatch';
  switch (symbol.type) {
    case 'fill':
      swatch.style.background = symbol.color;
      swatch.style.opacity = String(symbol.opacity ?? 1);
      if (symbol.outline) swatch.style.border = `${symbol.outline_width ?? 1}px solid ${symbol.outline}`;
      break;
    case 'line':
      swatch.style.background = 'transparent';
      swatch.style.borderBottom = `${symbol.width ?? 2}px solid ${symbol.color}`;
      swatch.style.opacity = String(symbol.opacity ?? 1);
      swatch.style.height = '0';
      break;
    case 'circle':
      swatch.style.background = symbol.color;
      swatch.style.borderRadius = '50%';
      swatch.style.opacity = String(symbol.opacity ?? 1);
      if (symbol.outline) swatch.style.border = `${symbol.outline_width ?? 1}px solid ${symbol.outline}`;
      break;
    case 'gradient': {
      const stops = symbol.stops.map((s) => s.color).join(',');
      swatch.style.background = `linear-gradient(to right, ${stops})`;
      break;
    }
    case 'image':
      swatch.style.background = `url(${symbol.href}) center/contain no-repeat`;
      break;
  }
  return swatch;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const urlDoc = new URLSearchParams(location.search).get('map');
if (urlDoc) {
  const option = document.createElement('option');
  option.value = urlDoc;
  option.textContent = `(from URL) ${urlDoc}`;
  selectEl.appendChild(option);
  selectEl.value = urlDoc;
  loadExample(urlDoc);
} else {
  selectEl.value = examples[0].path;
  loadExample(examples[0].path);
}
