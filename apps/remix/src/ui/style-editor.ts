// The style editor: paint controls and the style JSON, always in step.
//
// Three rules it keeps:
//   1. The JSON box always shows the CURRENT EFFECTIVE style — the layers that
//      are actually drawing, patch applied, never an empty box. A layer with no
//      `style` at all shows the default portrayal the renderer invented, so
//      there is always something to edit.
//   2. Moving a control rewrites the JSON text in the same frame.
//   3. Valid JSON typed in the box updates the map and the controls.
//
// What it writes back is a Style Object, and where the layer referenced a
// stylesheet it stays referenced: only the style layers that DIFFER from the
// publisher's become `style.layers`, which is exactly the patch the spec
// defines ("lets an editor change one color on a cataloged layer while keeping
// the reference to the publisher's stylesheet").

import type { Layer, Style, StyleLayer, Unknown } from '@cng-map-remix/map-doc';
import { h } from '../dom.ts';

export interface StyleEditorOptions {
  layer: Layer;
  /** The style layers currently drawing, patch already applied. */
  effective: StyleLayer[];
  /** The publisher's layers from `style.href`, for computing the patch. */
  referenced: StyleLayer[];
  onChange: (style: Style | undefined) => void;
}

interface PaintControl {
  property: string;
  label: string;
  kind: 'color' | 'number';
  min?: number;
  max?: number;
  step?: number;
}

const CONTROLS: Record<string, PaintControl[]> = {
  fill: [
    { property: 'fill-color', label: 'Fill', kind: 'color' },
    { property: 'fill-opacity', label: 'Fill opacity', kind: 'number', min: 0, max: 1, step: 0.05 },
    { property: 'fill-outline-color', label: 'Outline', kind: 'color' },
  ],
  line: [
    { property: 'line-color', label: 'Colour', kind: 'color' },
    { property: 'line-width', label: 'Width', kind: 'number', min: 0, max: 20, step: 0.25 },
    { property: 'line-opacity', label: 'Opacity', kind: 'number', min: 0, max: 1, step: 0.05 },
  ],
  circle: [
    { property: 'circle-color', label: 'Fill', kind: 'color' },
    { property: 'circle-radius', label: 'Radius', kind: 'number', min: 0, max: 40, step: 0.5 },
    { property: 'circle-opacity', label: 'Opacity', kind: 'number', min: 0, max: 1, step: 0.05 },
    { property: 'circle-stroke-color', label: 'Stroke', kind: 'color' },
    { property: 'circle-stroke-width', label: 'Stroke width', kind: 'number', min: 0, max: 10, step: 0.25 },
  ],
  raster: [{ property: 'raster-opacity', label: 'Opacity', kind: 'number', min: 0, max: 1, step: 0.05 }],
  'fill-extrusion': [
    { property: 'fill-extrusion-color', label: 'Colour', kind: 'color' },
    { property: 'fill-extrusion-opacity', label: 'Opacity', kind: 'number', min: 0, max: 1, step: 0.05 },
  ],
  heatmap: [{ property: 'heatmap-opacity', label: 'Opacity', kind: 'number', min: 0, max: 1, step: 0.05 }],
  symbol: [
    { property: 'text-color', label: 'Text', kind: 'color' },
    { property: 'text-halo-color', label: 'Halo', kind: 'color' },
    { property: 'text-opacity', label: 'Opacity', kind: 'number', min: 0, max: 1, step: 0.05 },
  ],
};

const DEFAULTS: Record<string, string | number> = {
  'fill-color': '#000000',
  'fill-opacity': 1,
  'fill-outline-color': '#000000',
  'line-color': '#000000',
  'line-width': 1,
  'line-opacity': 1,
  'circle-color': '#000000',
  'circle-radius': 5,
  'circle-opacity': 1,
  'circle-stroke-color': '#ffffff',
  'circle-stroke-width': 0,
  'raster-opacity': 1,
  'fill-extrusion-color': '#000000',
  'fill-extrusion-opacity': 1,
  'heatmap-opacity': 1,
  'text-color': '#000000',
  'text-halo-color': '#ffffff',
  'text-opacity': 1,
};

const isPlain = (value: unknown): value is string | number => typeof value === 'string' || typeof value === 'number';

/** CSS colour names and rgb() do not fit <input type=color>; hex does. */
function asHex(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  if (/^#[0-9a-f]{3}$/i.test(value)) {
    const [, r, g, b] = /^#(.)(.)(.)$/.exec(value) as RegExpExecArray;
    return `#${r as string}${r as string}${g as string}${g as string}${b as string}${b as string}`;
  }
  // Let the browser normalise anything else (named colours, rgb(), hsl()).
  const probe = document.createElement('canvas').getContext('2d');
  if (probe) {
    probe.fillStyle = '#000000';
    probe.fillStyle = value;
    const computed = probe.fillStyle;
    if (/^#[0-9a-f]{6}$/i.test(computed)) return computed;
  }
  return fallback;
}

const deepEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The Style Object for a set of effective layers: a patch when the layer
 * references a stylesheet, the whole set when it does not.
 */
export function styleFromEffective(layer: Layer, effective: StyleLayer[], referenced: StyleLayer[]): Style | undefined {
  const href = layer.style?.href;
  if (!href) return effective.length ? { layers: effective.map((l) => structuredClone(l)) } : undefined;

  const byId = new Map(referenced.map((l) => [l.id, l]));
  const patch = effective.filter((l) => !deepEqual(byId.get(l.id), l)).map((l) => structuredClone(l));
  return patch.length ? { href, layers: patch } : { href };
}

export interface StyleEditorHandle {
  el: HTMLElement;
  /** Replace the effective layers from outside (a reload changed them). */
  setEffective: (layers: StyleLayer[]) => void;
}

export function createStyleEditor(options: StyleEditorOptions): StyleEditorHandle {
  let effective: StyleLayer[] = structuredClone(options.effective);
  const controlsHost = h('div', { class: 'style-controls' });
  const status = h('p', { class: 'style-status' });
  const textarea = h('textarea', {
    class: 'style-json',
    spellcheck: 'false',
    rows: '16',
    'aria-label': 'Style layers as JSON',
  });

  let writingFromControls = false;

  const emit = (): void => {
    options.onChange(styleFromEffective(options.layer, effective, options.referenced));
  };

  const writeJson = (): void => {
    writingFromControls = true;
    textarea.value = JSON.stringify(effective, null, 2);
    writingFromControls = false;
  };

  const setPaint = (layerId: string, property: string, value: string | number): void => {
    const target = effective.find((l) => l.id === layerId);
    if (!target) return;
    const paint = { ...((target['paint'] as Unknown) ?? {}) };
    paint[property] = value;
    target['paint'] = paint;
    writeJson();
    emit();
  };

  const renderControls = (): void => {
    controlsHost.replaceChildren();
    if (!effective.length) {
      controlsHost.append(h('p', { class: 'muted', text: 'This layer draws nothing: no style layer binds to its source.' }));
      return;
    }
    for (const styleLayer of effective) {
      const type = String(styleLayer['type'] ?? 'unknown');
      const controls = CONTROLS[type] ?? [];
      const paint = (styleLayer['paint'] as Unknown) ?? {};
      const rows: HTMLElement[] = [];

      for (const control of controls) {
        const raw = paint[control.property];
        const fallback = DEFAULTS[control.property];
        if (raw !== undefined && !isPlain(raw)) {
          rows.push(
            h('label', { class: 'style-row style-row-expr' },
              h('span', { class: 'style-label', text: control.label }),
              h('code', { class: 'style-expr', text: 'data-driven expression — edit it in the JSON below', title: JSON.stringify(raw) }),
            ),
          );
          continue;
        }
        const value = raw ?? fallback;
        if (control.kind === 'color') {
          const hex = asHex(value, String(fallback ?? '#000000'));
          const input = h('input', { type: 'color', value: hex, class: 'style-color' });
          input.addEventListener('input', () => setPaint(styleLayer.id, control.property, input.value));
          rows.push(h('label', { class: 'style-row' }, h('span', { class: 'style-label', text: control.label }), input, h('code', { class: 'style-value', text: hex })));
        } else {
          const number = typeof value === 'number' ? value : Number(value ?? 0);
          const readout = h('code', { class: 'style-value', text: String(number) });
          const input = h('input', {
            type: 'range',
            class: 'style-range',
            min: String(control.min ?? 0),
            max: String(control.max ?? 1),
            step: String(control.step ?? 0.05),
            value: String(number),
          });
          input.addEventListener('input', () => {
            readout.textContent = input.value;
            setPaint(styleLayer.id, control.property, Number(input.value));
          });
          rows.push(h('label', { class: 'style-row' }, h('span', { class: 'style-label', text: control.label }), input, readout));
        }
      }

      controlsHost.append(
        h('fieldset', { class: 'style-layer' },
          h('legend', {}, h('code', { text: styleLayer.id }), h('span', { class: 'chip chip-quiet', text: type })),
          ...(rows.length ? rows : [h('p', { class: 'muted', text: `No quick controls for a ${type} layer — use the JSON below.` })]),
        ),
      );
    }
  };

  let timer: number | undefined;
  textarea.addEventListener('input', () => {
    if (writingFromControls) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(textarea.value) as unknown;
      } catch (cause) {
        status.textContent = `Not valid JSON yet: ${(cause as Error).message}`;
        status.className = 'style-status style-status-bad';
        return;
      }
      if (!Array.isArray(parsed) || !parsed.every((l) => l && typeof l === 'object' && typeof (l as Unknown)['id'] === 'string')) {
        status.textContent = 'Expected an array of MapLibre style layers, each with an id.';
        status.className = 'style-status style-status-bad';
        return;
      }
      effective = parsed as StyleLayer[];
      status.textContent = 'Applied.';
      status.className = 'style-status style-status-ok';
      renderControls();
      emit();
    }, 350);
  });

  const stylesheet = options.layer.style?.href;
  const el = h('div', { class: 'style-editor' },
    stylesheet
      ? h('p', { class: 'style-note' },
          'Edits are kept as a patch on ',
          h('a', { href: stylesheet, target: '_blank', rel: 'noreferrer', text: 'the publisher’s stylesheet' }),
          ', so their future updates still reach this map.',
        )
      : h('p', { class: 'style-note', text: 'This layer carries its style inline. Edits are written straight into the document.' }),
    controlsHost,
    h('div', { class: 'style-json-head' }, h('h4', { text: 'Style layers (JSON)' }), status),
    textarea,
  );

  renderControls();
  writeJson();

  return {
    el,
    setEffective: (layers) => {
      effective = structuredClone(layers);
      renderControls();
      writeJson();
    },
  };
}
