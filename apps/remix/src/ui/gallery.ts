// The gallery: the front door. Maps are the artifact, so the list of maps is
// what the app opens with — bundled samples and whatever is in this browser,
// side by side, each one openable and forkable.

import { effectiveBBox, isDataThumbnail, type MapDocument } from '@cng-map-remix/map-doc';
import { previewOf, type GalleryEntry } from '../store.ts';
import { h } from '../dom.ts';

export interface GalleryCallbacks {
  onOpen: (id: string) => void;
  onFork: (id: string) => void;
  onDelete: (id: string) => void;
  onNew: () => void;
  onOpenUrl: () => void;
}

const SWATCHES = ['#2b6cb0', '#c05621', '#2f855a', '#6b46c1', '#b83280', '#276749'];

/**
 * The card's picture, in order: the document's own `thumbnail` URL when it
 * has one — "Clients SHOULD show it when present" — else the app's stored
 * capture for this map id, else the abstract extent sketch below. Documents
 * no longer carry data-URI thumbnails (those were migrated into the store),
 * so a data URI found here is ignored rather than shown.
 */
function preview(entry: GalleryEntry, index: number): Element {
  const doc = entry.doc;
  const picture = (src: string, onError: (img: HTMLImageElement) => void): HTMLImageElement => {
    const img = h('img', { class: 'card-thumb', src, alt: '', loading: 'lazy', decoding: 'async' }) as HTMLImageElement;
    img.addEventListener('error', () => onError(img), { once: true });
    return img;
  };
  const fromStore = (swap: (el: Element) => void, miss: Element): void => {
    void previewOf(entry.id).then((stored) => {
      if (stored) swap(picture(stored, (img) => img.replaceWith(miss)));
    });
  };
  if (typeof doc.thumbnail === 'string' && doc.thumbnail !== '' && !isDataThumbnail(doc.thumbnail)) {
    // A hosted thumbnail can 404 or go stale; fall back to the stored
    // capture, then the sketch, rather than show a broken image.
    return picture(doc.thumbnail, (broken) => {
      const sketch = thumbnail(doc, index);
      broken.replaceWith(sketch);
      fromStore((el) => sketch.replaceWith(el), thumbnail(doc, index));
    });
  }
  const sketch = thumbnail(doc, index);
  fromStore((el) => sketch.replaceWith(el), thumbnail(doc, index));
  return sketch;
}

/** A tiny abstract map-shaped thumbnail from the document's own extent. */
function thumbnail(doc: MapDocument, index: number): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 120 72');
  svg.setAttribute('class', 'card-thumb');
  svg.setAttribute('aria-hidden', 'true');
  const colour = SWATCHES[index % SWATCHES.length] as string;
  const rect = (x: number, y: number, w: number, hh: number, fill: string, opacity = 1): void => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    node.setAttribute('x', String(x));
    node.setAttribute('y', String(y));
    node.setAttribute('width', String(w));
    node.setAttribute('height', String(hh));
    node.setAttribute('fill', fill);
    node.setAttribute('opacity', String(opacity));
    svg.append(node);
  };
  rect(0, 0, 120, 72, '#eef1f4');
  const box = effectiveBBox(doc);
  if (box) {
    const x = ((box[0] + 180) / 360) * 120;
    const y = ((90 - box[3]) / 180) * 72;
    const w = Math.max(3, ((box[2] - box[0]) / 360) * 120);
    const hh = Math.max(3, ((box[3] - box[1]) / 180) * 72);
    rect(x, y, w, hh, colour, 0.75);
  } else {
    rect(18, 14, 84, 44, colour, 0.4);
  }
  const count = Math.min(4, Array.isArray(doc.layers) ? doc.layers.length : 0);
  for (let i = 0; i < count; i++) rect(8 + i * 7, 62, 5, 5, colour, 0.9 - i * 0.15);
  return svg;
}

export function renderGallery(host: HTMLElement, entries: GalleryEntry[], callbacks: GalleryCallbacks): void {
  host.replaceChildren(
    h('header', { class: 'gallery-head' },
      h('div', {},
        h('h1', { text: 'Remixable maps' }),
        h('p', { class: 'lede', text: 'Each map is one Cloud-Native Map document: layers over a basemap, pointing at cloud-native data.' }),
      ),
      h('div', { class: 'gallery-actions' },
        h('button', { class: 'button', text: 'Open URL…', on: { click: () => callbacks.onOpenUrl() } }),
        h('button', { class: 'button button-primary', text: 'New blank map', on: { click: () => callbacks.onNew() } }),
      ),
    ),
    h('div', { class: 'gallery-grid' },
      ...entries.map((entry, index) =>
        h('article', { class: 'card' },
          h('button', { class: 'card-open', type: 'button', 'aria-label': `Open ${entry.title}`, on: { click: () => callbacks.onOpen(entry.id) } },
            preview(entry, index),
            h('div', { class: 'card-body' },
              h('h2', { class: 'card-title', text: entry.title }),
              h('p', { class: 'card-desc', text: (entry.description ?? '').split('\n')[0] ?? '' }),
            ),
          ),
          h('footer', { class: 'card-foot' },
            h('span', { class: `chip ${entry.origin === 'sample' ? 'chip-sample' : 'chip-saved'}`, text: entry.origin === 'sample' ? 'sample' : 'yours' }),
            h('span', { class: 'chip chip-quiet', text: `${entry.layerCount} layer${entry.layerCount === 1 ? '' : 's'}` }),
            entry.derivedFrom ? h('span', { class: 'chip chip-fork', text: 'forked', title: `Forked from ${entry.derivedFrom}` }) : false,
            h('span', { class: 'card-foot-spacer' }),
            h('button', { class: 'button button-small', text: 'Fork', title: 'Copy, recording the original as `derived_from`', on: { click: () => callbacks.onFork(entry.id) } }),
            entry.origin === 'saved'
              ? h('button', { class: 'button button-small button-danger', text: 'Delete', on: { click: () => callbacks.onDelete(entry.id) } })
              : false,
          ),
        ),
      ),
    ),
  );
}
