import Map from 'ol/Map.js';
import View from 'ol/View.js';
import 'ol/ol.css';
import type BaseLayer from 'ol/layer/Base.js';
import {
  applyMapDocument,
  wirePopups,
  getLegendPanels,
  setExclusiveLayer,
  type LegendPanel,
  type GroupObject,
  type MapDocument,
} from '../src/index.js';

interface ExampleEntry {
  group: string;
  label: string;
  path: string;
}

const examples: ExampleEntry[] = [
  { group: 'Spec examples', label: 'simple.map.json', path: './examples/spec/simple.map.json' },
  { group: 'Spec examples', label: 'remix.map.json', path: './examples/spec/remix.map.json' },
  { group: 'Spec examples', label: 'maplibre-extension.map.json (maplibre: fields ignored)', path: './examples/spec/maplibre-extension.map.json' },
  { group: 'Real data', label: 'COG, client-side (ol/source/GeoTIFF)', path: './examples/real/cog.map.json' },
  { group: 'Real data', label: 'OGC API - Tiles, vector (ldproxy Zoomstack)', path: './examples/real/ogc-tiles.map.json' },
  { group: 'Real data', label: 'WMS + WMTS (exclusive group, slot)', path: './examples/real/wms-wmts.map.json' },
  { group: 'Real data', label: 'FlatGeobuf + GeoParquet', path: './examples/real/vector-files.map.json' },
  { group: 'Real data', label: 'PMTiles vector (288MB archive, range requests)', path: './examples/real/pmtiles.map.json' },
  { group: 'Real data', label: 'Alternate deliveries (broken source falls back)', path: './examples/real/alternates.map.json' },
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

async function loadExample(path: string): Promise<void> {
  warningsEl.textContent = '';
  switcherEl.innerHTML = '';
  legendEl.innerHTML = '';
  metaEl.innerHTML = '<em>Loading&hellip;</em>';

  try {
    const result = await applyMapDocument(map, path);
    renderMeta(result.doc);
    renderWarnings(result.warnings, result.skippedLayerIds);
    renderSwitcher(result.doc);
    renderLegend();
  } catch (err) {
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

selectEl.value = examples[0].path;
loadExample(examples[0].path);
