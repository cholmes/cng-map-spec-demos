// The layer panel: this app's own, built from the render plan.
//
// Order follows the spec's step 5 — "Build the layer switcher from `groups`
// order then ungrouped layers in `layers` order (top-most first is
// conventional)" — and an exclusive group is drawn as radio buttons, because
// that is what "at most one member is visible" means to a reader.

import {
  isLocalLayer,
  layerState,
  type LayerOutcome,
  type LayerState,
  type Layer,
  type MapDocument,
  type PlanEntry,
  type RenderPlan,
  type Slot,
  type StyleLayer,
} from '@cng-map-remix/map-doc';
import type { LayerStatus } from '../engine.ts';
import { h, richText, section } from '../dom.ts';

export interface PanelCallbacks {
  onToggle: (id: string, visible: boolean) => void;
  onOpacity: (id: string, opacity: number) => void;
  onRemove: (id: string) => void;
  onMove: (id: string, direction: -1 | 1) => void;
  onSlot: (id: string, slot: Slot) => void;
  onZoomTo: (id: string) => void;
  onEditStyle: (id: string) => void;
  onAddLayer: () => void;
  onAddFromCatalog: () => void;
}

const KIND_LABEL: Record<string, string> = {
  pmtiles: 'PMTiles',
  tilejson: 'TileJSON',
  xyz: 'XYZ',
  'ogc-tiles': 'OGC Tiles',
  cog: 'COG',
  geojson: 'GeoJSON',
  geoparquet: 'GeoParquet',
  flatgeobuf: 'FlatGeobuf',
  wms: 'WMS',
  wmts: 'WMTS',
  'maplibre-style': 'Style',
};

/** The dot's colour class per library state. */
const DOT_CLASS: Record<LayerState['kind'], string> = {
  loading: 'status-loading',
  loaded: 'status-ready',
  approximated: 'status-warn',
  hidden: 'status-off',
  'hidden-by-group': 'status-off',
  skipped: 'status-warn',
  failed: 'status-error',
};

/** The engine's per-layer status, as the library's outcome vocabulary. */
function outcomeOf(status: LayerStatus | undefined): LayerOutcome | undefined {
  if (!status) return undefined;
  return {
    status: status.status,
    ...(status.message ? { message: status.message } : {}),
    ...(status.featureCount !== undefined ? { featureCount: status.featureCount } : {}),
    ...(status.delivery && !status.delivery.canonical
      ? { deliveredAs: status.delivery.source.type, deliveredPurpose: status.delivery.purpose }
      : {}),
  };
}

export interface PanelHandle {
  el: HTMLElement;
  render: (doc: MapDocument, plan: RenderPlan, statuses: Map<string, LayerStatus>) => void;
  /** Mount the style editor under a layer's row. */
  mountStyleEditor: (id: string, el: HTMLElement | null) => void;
  expand: (id: string) => void;
}

export function createPanel(callbacks: PanelCallbacks): PanelHandle {
  const list = h('div', { class: 'layer-list' });
  const empty = h('div', { class: 'layer-empty' },
    h('p', { text: 'No layers.' }),
    h('p', { class: 'muted', text: 'Add from a catalog or a URL, or drop a file on the map.' }),
  );
  const expanded = new Set<string>();
  const styleEditors = new Map<string, HTMLElement>();
  let lastRender: { doc: MapDocument; plan: RenderPlan; statuses: Map<string, LayerStatus> } | null = null;

  const panel = section({
    key: 'layers',
    title: 'Layers',
    defaultOpen: true,
    class: 'layer-panel',
    actions: [
      h('button', { class: 'button button-small', text: '+ Catalog', title: 'Add data from a STAC or Portolan catalog', on: { click: () => callbacks.onAddFromCatalog() } }),
      h('button', { class: 'button button-small', text: '+ URL', title: 'Add a layer by URL', on: { click: () => callbacks.onAddLayer() } }),
    ],
  });
  panel.body.append(list);
  const el = panel.el;

  function statusDot(state: LayerState): HTMLElement {
    return h('span', {
      class: `status-dot ${DOT_CLASS[state.kind]}`,
      title: state.detail ? `${state.text} ${state.detail}` : state.text,
      'aria-label': state.text,
    });
  }

  function row(entry: PlanEntry, plan: RenderPlan, statuses: Map<string, LayerStatus>, exclusive: boolean): HTMLElement {
    const layer = entry.layer;
    const status = statuses.get(layer.id);
    const state = layerState(plan, entry, outcomeOf(status));
    const isOpen = expanded.has(layer.id);
    const position = plan.entries.findIndex((e) => e.layer.id === layer.id);

    const toggle = h('input', {
      type: exclusive ? 'radio' : 'checkbox',
      class: 'layer-toggle',
      name: exclusive ? `group-${entry.group?.id ?? ''}` : `layer-${layer.id}`,
      checked: entry.visible,
      'aria-label': `Show ${layer.title ?? layer.id}`,
    });
    toggle.addEventListener('change', () => callbacks.onToggle(layer.id, toggle.checked));

    const name = h('button', { class: 'layer-name', type: 'button', on: { click: () => {
      if (isOpen) expanded.delete(layer.id);
      else expanded.add(layer.id);
      if (lastRender) render(lastRender.doc, lastRender.plan, lastRender.statuses);
    } } },
      h('span', { class: 'layer-title', text: layer.title ?? layer.id }),
      h('span', { class: 'layer-meta' },
        h('span', { class: 'chip chip-quiet', text: KIND_LABEL[layer.source.type] ?? layer.source.type }),
        isLocalLayer(layer) ? h('span', { class: 'chip chip-local', text: 'local file', title: 'These bytes live only in this browser session' }) : false,
        entry.slot === 'above-labels' ? h('span', { class: 'chip chip-quiet', text: 'above labels' }) : false,
        status?.featureCount !== undefined ? h('span', { class: 'chip chip-quiet', text: `${status.featureCount.toLocaleString()} features` }) : false,
        status?.delivery
          ? h('span', {
              class: 'chip chip-fast',
              text: `via ${status.delivery.source.type}`,
              title: `${status.delivery.reason} — the canonical ${layer.source.type} source stays in the document`,
            })
          : false,
      ),
    );

    const opacity = h('input', {
      type: 'range',
      class: 'layer-opacity',
      min: '0',
      max: '1',
      step: '0.05',
      value: String(entry.opacity),
      'aria-label': `Opacity of ${layer.title ?? layer.id}`,
      title: 'Opacity',
    });
    opacity.addEventListener('input', () => callbacks.onOpacity(layer.id, Number(opacity.value)));

    // Off and broken are different things, and the row says which: a hidden
    // layer greys out, a failed one is struck through (both, if both).
    const head = h('div', { class: `layer-head${entry.visible ? '' : ' is-hidden'}${state.kind === 'failed' ? ' is-failed' : ''}` },
      toggle,
      statusDot(state),
      name,
      h('div', { class: 'layer-head-actions' },
        h('button', { class: 'icon-button', text: '▲', title: 'Move up (towards the top of the map)', disabled: position >= plan.entries.length - 1, on: { click: () => callbacks.onMove(layer.id, 1) } }),
        h('button', { class: 'icon-button', text: '▼', title: 'Move down', disabled: position <= 0, on: { click: () => callbacks.onMove(layer.id, -1) } }),
      ),
    );

    const details = h('div', { class: 'layer-details' });
    if (isOpen) {
      if (layer.description) details.append(h('div', { class: 'layer-description' }, richText(layer.description)));
      details.append(
        h('p', { class: `layer-note layer-note-${state.kind}` },
          h('span', { text: state.text }),
          state.kind === 'hidden-by-group'
            ? h('button', {
                class: 'link-button',
                type: 'button',
                text: 'Show this one',
                on: { click: () => callbacks.onToggle(layer.id, true) },
              })
            : false,
        ),
      );

      details.append(
        h('div', { class: 'layer-fields' },
          h('label', { class: 'field field-inline' }, h('span', { text: 'Opacity' }), opacity, h('code', { text: entry.opacity.toFixed(2) })),
          h('label', { class: 'field field-inline' },
            h('span', { text: 'Slot' }),
            (() => {
              const select = h('select', { class: 'field-input field-input-small' },
                h('option', { value: 'below-labels', text: 'Below the basemap labels', selected: entry.slot === 'below-labels' }),
                h('option', { value: 'above-labels', text: 'Above everything', selected: entry.slot === 'above-labels' }),
              );
              select.addEventListener('change', () => callbacks.onSlot(layer.id, select.value as Slot));
              return select;
            })(),
          ),
        ),
      );

      const source = h('dl', { class: 'layer-source' });
      const href = layer.source.href;
      source.append(h('dt', { text: 'Source' }), h('dd', {}, h('code', { text: layer.source.type }), ' ', href ? h('a', { href, target: '_blank', rel: 'noreferrer', class: 'break', text: href }) : h('span', { class: 'muted', text: 'inline data' })));
      for (const [i, alternate] of (layer.source.alternates ?? []).entries()) {
        source.append(
          h('dt', { text: i === 0 ? 'Alternates' : '' }),
          h('dd', {},
            h('code', { text: alternate.type }),
            ' ',
            alternate.href ? h('a', { href: alternate.href, target: '_blank', rel: 'noreferrer', class: 'break', text: alternate.href }) : h('span', { class: 'muted', text: 'inline' }),
            status?.delivery?.source.href === alternate.href ? h('span', { class: 'muted', text: ' · drawn' }) : false,
          ),
        );
      }
      if (layer.style?.href) source.append(h('dt', { text: 'Stylesheet' }), h('dd', {}, h('a', { href: layer.style.href, target: '_blank', rel: 'noreferrer', class: 'break', text: layer.style.href })));
      if (layer.style?.layers?.length) source.append(h('dt', { text: 'Patch' }), h('dd', { text: `${layer.style.layers.length} style layer${layer.style.layers.length === 1 ? '' : 's'} overridden in this document` }));
      if (layer.provenance?.href) source.append(h('dt', { text: 'Provenance' }), h('dd', {}, h('a', { href: layer.provenance.href, target: '_blank', rel: 'noreferrer', class: 'break', text: layer.provenance.href }), layer.provenance.asset ? h('span', { class: 'muted', text: ` · asset “${layer.provenance.asset}”` }) : false));
      if (layer.attribution) source.append(h('dt', { text: 'Attribution' }), h('dd', { text: layer.attribution }));
      if (layer.popup?.attributes.length) source.append(h('dt', { text: 'Popup' }), h('dd', { text: layer.popup.attributes.join(', ') }));
      if (layer.tooltip?.attributes.length) source.append(h('dt', { text: 'Tooltip' }), h('dd', { text: layer.tooltip.attributes.join(', ') }));
      if (layer.highlight === true) source.append(h('dt', { text: 'Highlight' }), h('dd', { text: 'feature under the cursor' }));
      details.append(source);

      const styleable = entry.styleable;
      details.append(
        h('div', { class: 'layer-actions' },
          h('button', { class: 'button button-small', text: 'Zoom to', disabled: !(status?.bbox ?? layer.bbox), on: { click: () => callbacks.onZoomTo(layer.id) } }),
          styleable
            ? h('button', { class: 'button button-small', text: styleEditors.has(layer.id) ? 'Hide style' : 'Edit style', on: { click: () => callbacks.onEditStyle(layer.id) } })
            : h('span', {
                class: 'muted muted-inline',
                title: 'The server draws the pixels. Pick a style at the source instead.',
                text: `${KIND_LABEL[layer.source.type] ?? layer.source.type}: no editable style.`,
              }),
          h('button', { class: 'button button-small button-danger', text: 'Remove', on: { click: () => callbacks.onRemove(layer.id) } }),
        ),
      );

      const editor = styleEditors.get(layer.id);
      if (editor) details.append(editor);
    }

    return h('div', { class: `layer-row${isOpen ? ' is-open' : ''}`, dataset: { layer: layer.id } }, head, details);
  }

  function render(doc: MapDocument, plan: RenderPlan, statuses: Map<string, LayerStatus>): void {
    lastRender = { doc, plan, statuses };
    list.replaceChildren();
    if (!plan.entries.length) {
      list.append(empty);
      return;
    }
    for (const node of plan.switcher) {
      if (node.kind === 'group' && node.group) {
        const exclusive = node.group.group.visibility_mode === 'exclusive';
        list.append(
          h('div', { class: 'layer-group' },
            h('div', { class: 'layer-group-head' },
              h('span', { class: 'layer-group-title', text: node.group.group.title ?? node.group.group.id }),
              h('span', { class: 'chip chip-quiet', text: exclusive ? 'one at a time' : 'group' }),
            ),
            ...node.group.entries.map((entry) => row(entry, plan, statuses, exclusive)),
          ),
        );
      } else if (node.entry) {
        list.append(row(node.entry, plan, statuses, false));
      }
    }
  }

  return {
    el,
    render,
    mountStyleEditor: (id, editor) => {
      if (editor) styleEditors.set(id, editor);
      else styleEditors.delete(id);
      expanded.add(id);
      if (lastRender) render(lastRender.doc, lastRender.plan, lastRender.statuses);
    },
    expand: (id) => {
      expanded.add(id);
      if (lastRender) render(lastRender.doc, lastRender.plan, lastRender.statuses);
    },
  };
}

/** The style layers to show in the editor: what bound, else the inline ones. */
export function effectiveStyleLayers(layer: Layer, status: LayerStatus | undefined): StyleLayer[] {
  if (status?.styleLayers?.length) return status.styleLayers;
  return layer.style?.layers ?? [];
}
