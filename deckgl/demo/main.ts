/**
 * Demo harness.
 *
 * Deliberately thin: it loads a map document, hands it to `applyMapDocument`,
 * and then shows what the library decided — the layer switcher, the legends,
 * and above all the diagnostics, which are the point of the exercise.
 */

import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';

import {
  applyMapDocument,
  renderLegend,
  legendFromStyle,
  getCurrentView,
  exportMapDocument,
  serializeMapDocument,
  slugifyTitle,
  parseMapDocument,
  setCogGpuEnabled
} from '../src/index.js';
import type { CngMap, Diagnostic, Legend, MapDocument, PopupContent } from '../src/index.js';

setWorkerUrl(maplibreWorkerUrl);

/*
 * `cog` sources are portrayed on the GPU by default. Running
 * `cngCogGpu(false)` in the console and reloading draws them through the CPU
 * `colorize` fallback instead, which is how the two are compared by eye.
 */
(window as unknown as { cngCogGpu: (on: boolean) => void }).cngCogGpu = setCogGpuEnabled;

interface DemoEntry {
  id: string;
  label: string;
  group: string;
  /** A bundled document's URL, or … */
  url?: string;
  /** … an imported document, held for the session. */
  doc?: MapDocument;
  note?: string;
}

// The spec-repo entries are vendored by scripts/sync-examples.mjs — edit the
// documents there, not in demo/maps/. 'Spec samples' come from its samples/
// directory (every URL real and link-checked); 'Teaching documents' from its
// examples/ directory (deliberate placeholder URLs). 'deck.gl-specific'
// documents are this repo's own, exercising behaviours the corpus does not
// cover.
const DOCS: DemoEntry[] = [
  {
    id: 'pois',
    group: 'deck.gl-specific',
    label: 'Overture places, Paris (inline match/interpolate/filter/symbol)',
    url: './maps/pois.map.json'
  },
  {
    id: 'counties',
    group: 'deck.gl-specific',
    label: 'US counties (FlatGeobuf, exclusive group, filter toggle)',
    url: './maps/counties.map.json'
  },
  {
    id: 'alternates',
    group: 'deck.gl-specific',
    label: 'Alternates, slots and a raster overlay',
    url: './maps/alternates.map.json',
    note: 'The two label layers differ only in `slot`: visible in interleaved mode, identical in overlaid mode.'
  },
  {
    id: 'paper-final',
    group: 'Spec samples',
    label: 'Jamaica, on paper (built in GeoLibre, remixed)',
    url: 'https://cholmes.github.io/cng-map-spec-demos/paper-final.map.json'
  },
  {
    id: 'simple',
    group: 'Spec samples',
    label: 'simple.map.json (All The Places cafes)',
    url: './maps/simple.map.json'
  },
  {
    id: 'maplibre-extension',
    group: 'Spec samples',
    label: 'maplibre-extension.map.json (maplibre: fields)',
    url: './maps/maplibre-extension.map.json',
    note: 'The basemap really is MapLibre here, so terrain, sky and light apply — but deck.gl overlays do not drape over terrain and the globe projection breaks camera registration.'
  },
  {
    id: 'store-locators',
    group: 'Spec samples',
    label: 'Store locators (PMTiles + hosted style + provenance)',
    url: './maps/store-locators.map.json'
  },
  {
    id: 'us-counties',
    group: 'Spec samples',
    label: 'US counties (FlatGeobuf, inline style)',
    url: './maps/us-counties.map.json'
  },
  {
    id: 'sentinel-2-cog',
    group: 'Spec samples',
    label: 'Sentinel-2 COG (true colour, nodata)',
    url: './maps/sentinel-2-cog.map.json'
  },
  {
    id: 'italy-orthophotos',
    group: 'Spec samples',
    label: 'Italy orthophotos (exclusive group, tilejson)',
    url: './maps/italy-orthophotos.map.json'
  },
  {
    id: 'cog-rescale',
    group: 'Spec samples',
    label: 'COG, client-side (bidx/rescale/resampling)',
    url: './maps/cog-rescale.map.json'
  },
  {
    id: 'ogc-api-tiles',
    group: 'Spec samples',
    label: 'OGC API - Tiles, vector (ldproxy Zoomstack)',
    url: './maps/ogc-api-tiles.map.json'
  },
  {
    id: 'wms-wmts',
    group: 'Spec samples',
    label: 'WMS + WMTS (exclusive group, slot)',
    url: './maps/wms-wmts.map.json'
  },
  {
    id: 'vector-files',
    group: 'Spec samples',
    label: 'FlatGeobuf + GeoParquet',
    url: './maps/vector-files.map.json'
  },
  {
    id: 'nz-buildings-pmtiles',
    group: 'Spec samples',
    label: 'PMTiles vector (288MB archive, range requests)',
    url: './maps/nz-buildings-pmtiles.map.json'
  },
  {
    id: 'source-alternates',
    group: 'Spec samples',
    label: 'Alternate deliveries (deliberate 404 primary falls back)',
    url: './maps/source-alternates.map.json',
    note: 'The primary PMTiles source 404s on purpose; the OSM raster alternate renders, and the failure shows up in the diagnostics rather than as a broken map.'
  },
  {
    id: 'earthquakes-live',
    group: 'Spec samples',
    label: 'Earthquakes, live (USGS 30-day feed)',
    url: './maps/earthquakes-live.map.json'
  },
  {
    id: 'buildings-two-mappers',
    group: 'Spec samples',
    label: 'Buildings, two mappers (208GB PMTiles, Nairobi)',
    url: './maps/buildings-two-mappers.map.json'
  },
  {
    id: 'world-land-cover',
    group: 'Spec samples',
    label: 'World land cover (ESA WorldCover COG)',
    url: './maps/world-land-cover.map.json'
  },
  {
    id: 'gibs-daily-earth',
    group: 'Spec samples',
    label: 'GIBS daily Earth (WMTS, dimensions, alternates)',
    url: './maps/gibs-daily-earth.map.json'
  },
  {
    id: 'namib-sand-sea',
    group: 'Spec samples',
    label: 'Namib sand sea (Sentinel-2, three band views)',
    url: './maps/namib-sand-sea.map.json'
  },
  {
    id: 'us-county-income',
    group: 'Spec samples',
    label: 'US county income (one style, three deliveries)',
    url: './maps/us-county-income.map.json'
  },
  {
    id: 'ring-of-fire',
    group: 'Spec samples',
    label: 'Ring of Fire (quakes over faults, lineage)',
    url: './maps/ring-of-fire.map.json'
  },
  {
    id: 'hurricane-melissa',
    group: 'Spec samples',
    label: 'Hurricane Melissa (nested groups, annotations)',
    url: './maps/hurricane-melissa.map.json'
  },
  {
    id: 'remix',
    group: 'Teaching documents (placeholder URLs)',
    label: 'remix.map.json (nothing renders by design)',
    url: './maps/remix.map.json',
    note: 'Verbatim from the spec, with illustrative example.com hosts: nothing renders by design, and the interesting output is the diagnostics — skipped layers, not a failed map.'
  }
];

/** The spec's closed status vocabulary, in the order the panel lists it. */
const KINDS: Array<Diagnostic['kind']> = [
  'failed',
  'skipped',
  'approximated',
  'hidden-by-group',
  'hidden',
  'loading',
  'loaded'
];

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const docSelect = $<HTMLSelectElement>('doc-select');
const modeSelect = $<HTMLSelectElement>('mode-select');
const descriptionEl = $<HTMLParagraphElement>('doc-description');
const layersEl = $<HTMLDivElement>('layers');
const legendEl = $<HTMLDivElement>('legend');
const legendSection = $<HTMLElement>('legend-section');
const diagnosticsEl = $<HTMLDivElement>('diagnostics');
const diagFiltersEl = $<HTMLDivElement>('diag-filters');
const diagCountsEl = $<HTMLSpanElement>('diag-counts');
const attributionEl = $<HTMLParagraphElement>('attribution');
const popupEl = $<HTMLDivElement>('popup');
const tooltipEl = $<HTMLDivElement>('tooltip');
const statusEl = $<HTMLDivElement>('status');
const importBtn = $<HTMLButtonElement>('import-btn');
const exportBtn = $<HTMLButtonElement>('export-btn');
const importFileEl = $<HTMLInputElement>('import-file');
const panelEl = $<HTMLElement>('panel');
const sheetBar = $<HTMLButtonElement>('sheet-bar');
const sheetTitle = $<HTMLSpanElement>('sheet-title');

// Mobile bottom sheet: the bar toggles the panel open; desktop never shows it.
sheetBar.onclick = () => {
  const open = panelEl.classList.toggle('open');
  sheetBar.setAttribute('aria-expanded', String(open));
};

for (const group of [...new Set(DOCS.map((d) => d.group))]) {
  const optgroup = document.createElement('optgroup');
  optgroup.label = group;
  for (const d of DOCS.filter((e) => e.group === group)) {
    const option = document.createElement('option');
    option.value = d.id;
    option.textContent = d.label;
    optgroup.append(option);
  }
  docSelect.append(optgroup);
}

const map = new MapLibreMap({
  container: 'map',
  style: { version: 8, sources: {}, layers: [] },
  center: [0, 20],
  zoom: 1.5,
  attributionControl: { compact: true },
  // MapLibre asks for a context without antialiasing, which an interleaved
  // deck.gl then shares. Asking for it here is the alternative to setting
  // lineAntialiasing on every layer.
  canvasContextAttributes: { antialias: true }
});

let current: CngMap | null = null;
const hidden = new Set<Diagnostic['kind']>();
/** Serialises loads: switching document and mode fires two changes at once. */
let pending: Promise<void> = Promise.resolve();
let generation = 0;
/**
 * The first document of the session has nowhere to fly *from* — the map was
 * constructed at a default view it was never meant to show — so it cuts to
 * its view. Every document after it is a move between two real places, which
 * is what the arc is for.
 */
let firstLoad = true;

function escapeHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function renderDiagnostics(diagnostics: Diagnostic[]): void {
  const counts = KINDS.map((k) => ({
    kind: k,
    n: diagnostics.filter((d) => d.kind === k).length
  }));
  diagCountsEl.textContent = `${diagnostics.length} total`;

  diagFiltersEl.replaceChildren(
    ...counts.map(({ kind, n }) => {
      const b = document.createElement('button');
      b.className = 'chip';
      b.textContent = `${kind} ${n}`;
      b.setAttribute('aria-pressed', String(!hidden.has(kind)));
      b.onclick = () => {
        if (hidden.has(kind)) hidden.delete(kind);
        else hidden.add(kind);
        renderDiagnostics(diagnostics);
      };
      return b;
    })
  );

  const shown = diagnostics.filter((d) => !hidden.has(d.kind));
  diagnosticsEl.innerHTML =
    shown.length === 0
      ? '<p class="hint">Nothing to report.</p>'
      : shown
          .map(
            (d) =>
              `<div class="diag ${d.kind}">
                 <div class="head"><span>${escapeHtml(d.kind)}</span>
                 <code>${escapeHtml(d.scope)}</code><code>${escapeHtml(d.construct)}</code></div>
                 <div class="msg">${escapeHtml(d.message)}</div>
               </div>`
          )
          .join('');
}

function renderSwitcher(cng: CngMap): void {
  const { groups, entries } = cng.switcher();
  const parts: HTMLElement[] = [];

  const row = (entry: (typeof entries)[number]): HTMLElement => {
    const div = document.createElement('div');
    div.className = `layer-row${entry.renderable ? '' : ' unrenderable'}`;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = entry.visible;
    input.disabled = !entry.renderable;
    input.id = `chk-${entry.id}`;
    input.onchange = () => {
      cng.setLayerVisible(entry.id, input.checked);
      renderSwitcher(cng);
      renderLegends(cng);
    };
    const label = document.createElement('label');
    label.htmlFor = input.id;
    const zoomWindow =
      entry.layer.minzoom !== undefined || entry.layer.maxzoom !== undefined
        ? ` · z${entry.layer.minzoom ?? 0}–${entry.layer.maxzoom ?? 24}`
        : '';
    label.innerHTML =
      `${escapeHtml(entry.title)}<span class="meta">${escapeHtml(entry.layer.source.type)}` +
      `${entry.layer.slot ? ` · ${escapeHtml(entry.layer.slot)}` : ''}${zoomWindow}` +
      `${entry.renderable ? '' : ' · skipped'}</span>`;
    div.append(input, label);
    return div;
  };

  // Switcher order: groups in `groups` order, then ungrouped layers, top-most
  // first (the conventional reading of step 5).
  for (const g of groups) {
    const members = entries.filter((e) => e.group === g.id);
    if (members.length === 0) continue;
    const h = document.createElement('div');
    h.className = 'group-title';
    h.innerHTML = `${escapeHtml(g.title ?? g.id)} <span class="mode">${escapeHtml(
      g.visibility_mode ?? 'independent'
    )}</span>`;
    parts.push(h, ...members.reverse().map(row));
  }
  const ungrouped = entries.filter((e) => !e.group);
  parts.push(...ungrouped.reverse().map(row));
  layersEl.replaceChildren(...parts);

  // The map's own attribution "belongs to no source and so has no renderer to
  // put it in: surfacing it is the embedding application's job" — this demo is
  // that application, and it reads the handle's `attribution`.
  const attributions = [
    cng.attribution,
    ...entries.filter((e) => e.visible && e.renderable).map((e) => e.attribution)
  ].filter(Boolean);
  attributionEl.textContent = [...new Set(attributions)].join(' · ');
}

function renderLegends(cng: CngMap): void {
  const chunks: string[] = [];
  // "clients show this first, then the legends of visible layers".
  if (cng.doc.legend) chunks.push(renderLegend(cng.doc.legend as Legend));
  for (const entry of cng.switcher().entries) {
    if (!entry.visible || !entry.renderable) continue;
    if (entry.layer.legend) chunks.push(renderLegend(entry.layer.legend as Legend));
  }
  legendSection.hidden = chunks.length === 0;
  legendEl.innerHTML = chunks.join('');
}

function showPopup(popup: PopupContent | null): void {
  if (!popup) {
    popupEl.hidden = true;
    return;
  }
  popupEl.hidden = false;
  popupEl.innerHTML =
    `<button aria-label="Close">×</button><h3>${escapeHtml(
      popup.layer.title ?? popup.layer.id
    )}</h3><table>` +
    popup.rows
      .map(
        ([name, value]) =>
          `<tr><th>${escapeHtml(name)}</th><td>${
            value === undefined ? '<em style="opacity:.5">absent</em>' : escapeHtml(value)
          }</td></tr>`
      )
      .join('') +
    '</table>';
  popupEl.querySelector('button')!.onclick = () => {
    popupEl.hidden = true;
  };
}

/** A hover tooltip: terse rows beside the cursor, no chrome. */
function showTooltip(tip: PopupContent | null): void {
  if (!tip || !tip.lngLat) {
    tooltipEl.hidden = true;
    return;
  }
  const { x, y } = map.project(tip.lngLat);
  tooltipEl.hidden = false;
  tooltipEl.style.left = `${Math.round(x) + 12}px`;
  tooltipEl.style.top = `${Math.round(y) + 12}px`;
  tooltipEl.innerHTML = tip.rows
    .map(
      ([name, value]) =>
        `<div><span style="color:var(--muted)">${escapeHtml(name)}</span> ${
          value === undefined ? '<em style="opacity:.5">absent</em>' : escapeHtml(value)
        }</div>`
    )
    .join('');
}

function load(): Promise<void> {
  const mine = ++generation;
  pending = pending.then(() => (mine === generation ? loadNow() : undefined));
  return pending;
}

async function loadNow(): Promise<void> {
  const entry = DOCS.find((d) => d.id === docSelect.value) ?? DOCS[0]!;
  const interleaved = modeSelect.value === 'interleaved';
  statusEl.textContent = `Loading ${entry.label}…`;
  popupEl.hidden = true;
  tooltipEl.hidden = true;

  current?.destroy();
  current = null;

  try {
    const input = entry.doc ?? new URL(entry.url!, location.href).toString();
    const cng = await applyMapDocument(map, input, {
      interleaved,
      camera: firstLoad ? 'jump' : 'fly',
      onPopup: showPopup,
      onTooltip: showTooltip,
      onDiagnostics: renderDiagnostics
    });
    current = cng;
    firstLoad = false;

    const parts = [cng.doc.description, entry.note].filter(Boolean);
    descriptionEl.innerHTML = parts.map((p) => escapeHtml(p)).join('<br><br>');

    // Offer a derived legend for any layer that authored none, which is the
    // cheapest way to see how little a client can infer from a style alone.
    renderSwitcher(cng);
    renderLegends(cng);
    const derived = cng
      .switcher()
      .entries.filter((e) => e.visible && e.renderable && !e.layer.legend);
    if (derived.length > 0) {
      const extra = derived
        .map((e) => {
          const l = legendFromStyle(e.layer, []);
          return l ? renderLegend(l) : '';
        })
        .filter(Boolean)
        .join('');
      if (extra) legendEl.insertAdjacentHTML('beforeend', extra);
    }

    renderDiagnostics(cng.diagnostics);
    statusEl.textContent = `${entry.label} · ${interleaved ? 'interleaved' : 'overlaid'}`;
    sheetTitle.textContent = cng.doc.title ?? entry.label;
  } catch (err) {
    // Clear everything the previous document rendered: leaving the old
    // description/switcher/legend up under the newly selected entry's name
    // is the stale-description bug.
    descriptionEl.innerHTML = entry.note ? escapeHtml(entry.note) : '';
    layersEl.replaceChildren();
    legendEl.innerHTML = '';
    legendSection.hidden = true;
    attributionEl.textContent = '';
    sheetTitle.textContent = entry.label;
    statusEl.textContent = 'Failed to load';
    diagnosticsEl.innerHTML = `<div class="diag unsupported"><div class="msg">${escapeHtml(
      err instanceof Error ? err.message : String(err)
    )}</div></div>`;
  }
}

docSelect.onchange = () => void load();
modeSelect.onchange = () => void load();

/* ---- import / export ---- */

let importedCount = 0;

function importText(text: string): void {
  let doc: MapDocument;
  try {
    doc = parseMapDocument(text);
  } catch (err) {
    statusEl.textContent = (err as Error).message;
    return;
  }
  const entry: DemoEntry = {
    id: `imported-${++importedCount}`,
    group: 'Imported',
    label: `(imported) ${doc.title ?? 'untitled'}`,
    doc
  };
  DOCS.push(entry);
  const option = document.createElement('option');
  option.value = entry.id;
  option.textContent = entry.label;
  docSelect.append(option);
  docSelect.value = entry.id;
  void load();
}

importBtn.onclick = () => importFileEl.click();
importFileEl.onchange = () => {
  const file = importFileEl.files?.[0];
  if (file) void file.text().then(importText);
  importFileEl.value = '';
};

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
  if (file) void file.text().then(importText);
});

exportBtn.onclick = () => {
  if (!current) {
    statusEl.textContent = 'nothing loaded to export';
    return;
  }
  const visibility: Record<string, boolean> = {};
  for (const entry of current.switcher().entries) visibility[entry.id] = entry.visible;
  const exported = exportMapDocument(current.doc, { view: getCurrentView(map), visibility });
  const blob = new Blob([serializeMapDocument(exported)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${slugifyTitle(exported.title)}.map.json`;
  a.click();
  URL.revokeObjectURL(url);
};

map.once('load', () => {
  const urlDoc = new URLSearchParams(location.search).get('map');
  if (urlDoc) {
    const entry: DemoEntry = { id: 'from-url', group: 'Imported', label: `(from URL) ${urlDoc}`, url: urlDoc };
    DOCS.push(entry);
    const option = document.createElement('option');
    option.value = entry.id;
    option.textContent = entry.label;
    docSelect.append(option);
    docSelect.value = entry.id;
  }
  void load();
});
