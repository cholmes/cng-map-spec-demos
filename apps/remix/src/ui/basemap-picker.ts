// The basemap picker: its own control, not a <select> among metadata fields.
//
// A short list on purpose — the Portolan tile service's own basemaps, two
// outsiders, and "no basemap" — plus "add your own", because the `basemap`
// field is an ordinary Layer Object and anything that can be a layer can be a
// basemap.

import {
  BASEMAP_CHOICES,
  customBasemap,
  matchBasemap,
  type BasemapChoice,
  type CustomBasemapKind,
  type Layer,
} from '@cng-map-remix/map-doc';
import { addCustomBasemap, customBasemaps, removeCustomBasemap, type StoredBasemap } from '../store.ts';
import { dialog, h, section, toast } from '../dom.ts';

const SWATCH: Record<BasemapChoice['tone'], string> = {
  light: 'linear-gradient(135deg,#f7f6f3 0%,#e7e3da 55%,#cfd6cf 100%)',
  dark: 'linear-gradient(135deg,#23262b 0%,#2f3640 55%,#171a1f 100%)',
  satellite: 'linear-gradient(135deg,#2f4b2f 0%,#5d6b3a 45%,#7a6a4a 100%)',
  none: 'repeating-conic-gradient(#e2e5e9 0% 25%, #f6f7f9 0% 50%) 0 0/14px 14px',
};

/** Per-basemap swatches, so the four light ones are told apart at a glance. */
const KEY_SWATCH: Record<string, string> = {
  'portolan-light': 'linear-gradient(135deg,#fbfaf7 0%,#eceade 48%,#d4ddd2 100%)',
  'portolan-paper': 'linear-gradient(135deg,#f3ede1 0%,#e3d8c3 55%,#cdbfa4 100%)',
  'openfreemap-liberty': 'linear-gradient(135deg,#f6f8f6 0%,#dceadd 50%,#bcd3e8 100%)',
  'osm-raster': 'linear-gradient(135deg,#f2efe9 0%,#dfe6cf 45%,#aad3df 100%)',
};

const swatchFor = (choice: BasemapChoice): string => KEY_SWATCH[choice.key] ?? SWATCH[choice.tone];

export interface BasemapPickerOptions {
  current: Layer | undefined;
  onPick: (layer: Layer | undefined) => void;
}

export interface BasemapPickerHandle {
  el: HTMLElement;
  refresh: (current: Layer | undefined) => void;
  /** Name the visible layer that hides the basemap, or null when none does. */
  setCover: (layerTitle: string | null) => void;
}

function storedChoices(): BasemapChoice[] {
  return customBasemaps().map((b) => ({ key: b.key, label: b.label, tone: b.tone, note: 'Added by you', layer: b.layer as Layer }));
}

export function createBasemapPicker(options: BasemapPickerOptions): BasemapPickerHandle {
  const list = h('div', { class: 'basemap-list', role: 'radiogroup', 'aria-label': 'Basemap' });
  const cover = h('p', { class: 'section-note', hidden: true });
  const panel = section({ key: 'basemap', title: 'Basemap', defaultOpen: false });
  panel.body.append(list);
  // Outside the collapsible body: a basemap nobody can see is exactly what a
  // collapsed panel would hide.
  panel.el.insertBefore(cover, panel.body);
  let current = options.current;

  const activeChoice = (): BasemapChoice | undefined => {
    const href = current?.source.href;
    const all = [...BASEMAP_CHOICES, ...storedChoices()];
    return all.find((c) => (c.layer ? c.layer.source.href === href : current === undefined));
  };

  const syncSummary = (): void => {
    const choice = activeChoice();
    const label = choice?.label ?? current?.title ?? 'From the document';
    panel.setSummary(
      h('span', { class: 'basemap-summary' },
        h('span', { class: 'basemap-swatch basemap-swatch-small', style: { background: choice ? swatchFor(choice) : SWATCH.light } }),
        h('span', { class: 'basemap-summary-name', text: label }),
      ),
    );
  };

  const render = (): void => {
    list.replaceChildren();
    const activeKey = matchBasemap(current);
    const activeHref = current?.source.href;
    const choices = [...BASEMAP_CHOICES.filter((c) => c.key !== 'none'), ...storedChoices(), ...BASEMAP_CHOICES.filter((c) => c.key === 'none')];

    for (const choice of choices) {
      const selected = choice.layer ? choice.layer.source.href === activeHref : current === undefined;
      const stored = storedChoices().some((s) => s.key === choice.key);
      const button = h('button', {
        class: `basemap-card${selected ? ' is-selected' : ''}`,
        role: 'radio',
        'aria-checked': String(selected),
        type: 'button',
        on: {
          click: () => {
            current = choice.layer ? structuredClone(choice.layer) : undefined;
            options.onPick(current);
            render();
            syncSummary();
          },
        },
      },
        h('span', { class: 'basemap-swatch', style: { background: swatchFor(choice) } }),
        h('span', { class: 'basemap-text' },
          h('span', { class: 'basemap-name', text: choice.label }),
          choice.note ? h('span', { class: 'basemap-note', text: choice.note }) : false,
        ),
        stored
          ? h('span', {
              class: 'basemap-remove',
              title: 'Forget this basemap',
              text: '×',
              on: {
                click: (event: Event) => {
                  event.stopPropagation();
                  removeCustomBasemap(choice.key);
                  render();
                },
              },
            })
          : false,
      );
      list.append(button);
    }

    if (activeKey === 'custom' && current && !storedChoices().some((s) => s.layer?.source.href === activeHref)) {
      list.append(
        h('div', { class: 'basemap-card is-selected basemap-card-current' },
          h('span', { class: 'basemap-swatch', style: { background: SWATCH.light } }),
          h('span', { class: 'basemap-text' },
            h('span', { class: 'basemap-name', text: current.title ?? 'This map’s basemap' }),
            h('span', { class: 'basemap-note', text: `${current.source.type} · from the document` }),
          ),
        ),
      );
    }

    list.append(
      h('button', { class: 'basemap-card basemap-card-add', type: 'button', on: { click: () => openAddDialog((layer, stored) => {
        addCustomBasemap(stored);
        current = layer;
        options.onPick(layer);
        render();
      }) } },
        h('span', { class: 'basemap-swatch basemap-swatch-add', text: '+' }),
        h('span', { class: 'basemap-text' },
          h('span', { class: 'basemap-name', text: 'Add your own' }),
          h('span', { class: 'basemap-note', text: 'Style URL, PMTiles, XYZ or WMTS' }),
        ),
      ),
    );
  };

  render();
  syncSummary();
  return {
    el: panel.el,
    refresh: (next) => {
      current = next;
      render();
      syncSummary();
    },
    setCover: (layerTitle) => {
      cover.hidden = layerTitle === null;
      cover.textContent = layerTitle === null ? '' : `Mostly hidden under “${layerTitle}”.`;
    },
  };
}

const KIND_LABEL: Record<CustomBasemapKind, string> = {
  'maplibre-style': 'MapLibre style JSON',
  pmtiles: 'PMTiles raster archive',
  xyz: 'XYZ raster tiles',
  wmts: 'WMTS',
};

const TONE_FOR: Record<CustomBasemapKind, StoredBasemap['tone']> = {
  'maplibre-style': 'light',
  pmtiles: 'satellite',
  xyz: 'light',
  wmts: 'satellite',
};

function openAddDialog(onAdd: (layer: Layer, stored: StoredBasemap) => void): void {
  const handle = dialog('Add a basemap');
  const kind = h('select', { class: 'field-input' },
    ...(Object.keys(KIND_LABEL) as CustomBasemapKind[]).map((k) => h('option', { value: k, text: KIND_LABEL[k] })),
  );
  const href = h('input', { class: 'field-input', type: 'url', placeholder: 'https://…', required: true });
  const title = h('input', { class: 'field-input', type: 'text', placeholder: 'Optional name' });
  const attribution = h('input', { class: 'field-input', type: 'text', placeholder: 'Attribution to show' });
  const layerName = h('input', { class: 'field-input', type: 'text', placeholder: 'Layer name' });
  const styleName = h('input', { class: 'field-input', type: 'text', placeholder: 'default' });
  const tms = h('input', { class: 'field-input', type: 'text', placeholder: 'WebMercatorQuad' });
  const wmtsFields = h('div', { class: 'field-group', hidden: true },
    h('label', { class: 'field' }, h('span', { text: 'WMTS layer' }), layerName),
    h('label', { class: 'field' }, h('span', { text: 'WMTS style' }), styleName),
    h('label', { class: 'field' }, h('span', { text: 'Tile matrix set' }), tms),
  );
  kind.addEventListener('change', () => {
    wmtsFields.hidden = kind.value !== 'wmts';
    href.placeholder = kind.value === 'xyz' ? 'https://host/{z}/{x}/{y}.png' : 'https://…';
  });

  handle.body.append(
    h('label', { class: 'field' }, h('span', { text: 'Kind' }), kind),
    h('label', { class: 'field' }, h('span', { text: 'URL' }), href),
    wmtsFields,
    h('label', { class: 'field' }, h('span', { text: 'Name' }), title),
    h('label', { class: 'field' }, h('span', { text: 'Attribution' }), attribution),
    h('footer', { class: 'dialog-actions' },
      h('button', { class: 'button', text: 'Cancel', on: { click: () => handle.close() } }),
      h('button', { class: 'button button-primary', text: 'Add basemap', on: { click: () => {
        const result = customBasemap({
          kind: kind.value as CustomBasemapKind,
          href: href.value,
          ...(title.value ? { title: title.value } : {}),
          ...(attribution.value ? { attribution: attribution.value } : {}),
          ...(layerName.value ? { layer: layerName.value } : {}),
          ...(styleName.value ? { style: styleName.value } : {}),
          ...(tms.value ? { tileMatrixSet: tms.value } : {}),
        });
        if (!result.ok) {
          toast(result.reason, 'error');
          return;
        }
        const stored: StoredBasemap = {
          key: `custom:${result.layer.source.href as string}`,
          label: result.layer.title ?? 'Custom basemap',
          tone: TONE_FOR[kind.value as CustomBasemapKind],
          layer: result.layer,
        };
        onAdd(result.layer, stored);
        handle.close();
      } } }),
    ),
  );
}
