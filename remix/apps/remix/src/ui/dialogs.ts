// The dialogs: catalog import, share, lineage, map metadata, STAC Item export.

import {
  carriedFieldNotes,
  lineage,
  mapToStacItem,
  unresolvedReferences,
  validateMapDocument,
  type Layer,
  type MapDocument,
} from '@cng-map-remix/map-doc';
import { candidatesFor, collectionsFrom, withRasterPreset, type CandidateLayer, type CatalogCollection } from '../catalog.ts';
import { download, mapUrlLink, packToHash, sidecarName } from '../share.ts';
import { dialog, h, richText, toast } from '../dom.ts';
import { previewOf, settings } from '../store.ts';

// --- add from a catalog ----------------------------------------------------

const DEFAULT_CATALOGS = [
  { label: 'All The Places (brand locations)', url: 'https://data.source.coop/portolan-mirrors/all-the-places/catalog.json' },
  { label: 'AGEA orthophotos of Italy', url: 'https://data.source.coop/portolan-mirrors/agea-it-aerial-ortho/catalog.json' },
];

export function openCatalogDialog(existingIds: Set<string>, onAdd: (layers: Layer[]) => void): void {
  const handle = dialog('Add data from a catalog', { wide: true });
  const input = h('input', { class: 'field-input', type: 'url', placeholder: 'https://…/catalog.json or …/collection.json', value: DEFAULT_CATALOGS[0]?.url ?? '' });
  const status = h('p', { class: 'muted' });
  const results = h('div', { class: 'catalog-results' });
  const chosen = new Map<string, CandidateLayer>();
  const addButton = h('button', { class: 'button button-primary', text: 'Add 0 layers', disabled: true });

  const refreshButton = (): void => {
    addButton.textContent = `Add ${chosen.size} layer${chosen.size === 1 ? '' : 's'}`;
    addButton.disabled = chosen.size === 0;
  };

  const renderCandidate = (candidate: CandidateLayer): HTMLElement => {
    const row = h('div', { class: 'catalog-row' });
    const checkbox = h('input', { type: 'checkbox', 'aria-label': `Add ${candidate.title}` });
    let current = candidate;

    const styleSelect =
      candidate.styles.length > 1
        ? (() => {
            const select = h('select', { class: 'field-input field-input-small' },
              ...candidate.styles.map((s) => h('option', { value: s.url, text: s.isDefault ? `${s.title} (default)` : s.title })),
            );
            select.addEventListener('change', () => {
              if (!current.layer) return;
              current = { ...current, layer: { ...current.layer, style: { href: select.value } } };
              if (checkbox.checked) chosen.set(current.key, current);
            });
            return select;
          })()
        : null;

    const presetSelect =
      candidate.presets && candidate.presets.length > 1
        ? (() => {
            const select = h('select', { class: 'field-input field-input-small' }, ...candidate.presets.map((p) => h('option', { value: p, text: p })));
            select.addEventListener('change', () => {
              current = withRasterPreset(current, select.value);
              if (checkbox.checked) chosen.set(current.key, current);
            });
            return select;
          })()
        : null;

    checkbox.addEventListener('change', () => {
      if (checkbox.checked) chosen.set(current.key, current);
      else chosen.delete(current.key);
      refreshButton();
    });

    row.append(
      candidate.layer ? checkbox : h('span', { class: 'catalog-blocked', text: '—' }),
      h('div', { class: 'catalog-row-body' },
        h('div', { class: 'catalog-row-title' },
          h('span', { text: candidate.title }),
          candidate.layer ? h('span', { class: 'chip chip-quiet', text: candidate.layer.source.type }) : false,
          candidate.delivery === 'tile-service'
            ? h('span', { class: 'chip chip-fast', text: 'via tile service', title: 'Served by tiles.portolan-sdi.org. Faster than range-reading the archive.' })
            : false,
        ),
        candidate.reason ? h('p', { class: 'muted', text: candidate.reason }) : false,
        styleSelect ? h('label', { class: 'field field-inline' }, h('span', { text: 'Style' }), styleSelect) : false,
        presetSelect ? h('label', { class: 'field field-inline' }, h('span', { text: 'Preset' }), presetSelect) : false,
      ),
    );
    return row;
  };

  const load = async (): Promise<void> => {
    results.replaceChildren();
    chosen.clear();
    refreshButton();
    status.textContent = 'Fetching…';
    try {
      const collections = await collectionsFrom(input.value.trim(), (text) => {
        status.textContent = text;
      });
      status.textContent = `${collections.length} collection${collections.length === 1 ? '' : 's'}. Checking what can be drawn…`;
      const prefer = settings().preferTileService;
      for (const collection of collections) {
        const candidates = await candidatesFor(collection, { preferTileService: prefer });
        results.append(
          h('section', { class: 'catalog-collection' },
            h('header', { class: 'catalog-collection-head' },
              collection.thumbnail ? h('img', { class: 'catalog-thumb', src: collection.thumbnail, alt: '', loading: 'lazy' }) : false,
              h('div', {},
                h('h3', { text: collection.title }),
                h('a', { class: 'break muted', href: collection.url, target: '_blank', rel: 'noreferrer', text: collection.url }),
              ),
            ),
            ...candidates.map(renderCandidate),
          ),
        );
      }
      status.textContent = `${collections.length} collection${collections.length === 1 ? '' : 's'} read.`;
    } catch (cause) {
      status.textContent = '';
      results.append(h('p', { class: 'error-text', text: (cause as Error).message }));
    }
  };

  handle.body.append(
    h('div', { class: 'catalog-presets' }, ...DEFAULT_CATALOGS.map((c) => h('button', { class: 'button button-small', text: c.label, on: { click: () => { input.value = c.url; void load(); } } }))),
    h('label', { class: 'field' }, h('span', { text: 'Catalog or collection URL' }), input),
    h('div', { class: 'field-inline' }, h('button', { class: 'button', text: 'Read catalog', on: { click: () => void load() } }), status),
    results,
    h('footer', { class: 'dialog-actions' },
      h('button', { class: 'button', text: 'Cancel', on: { click: () => handle.close() } }),
      addButton,
    ),
  );

  addButton.addEventListener('click', () => {
    const layers: Layer[] = [];
    const taken = new Set(existingIds);
    for (const candidate of chosen.values()) {
      if (!candidate.layer) continue;
      const layer = structuredClone(candidate.layer);
      let id = layer.id;
      let n = 2;
      while (taken.has(id)) id = `${layer.id}-${n++}`;
      layer.id = id;
      taken.add(id);
      layers.push(layer);
    }
    onAdd(layers);
    handle.close();
  });
}

// --- share -----------------------------------------------------------------

function copyRow(label: string, value: string, note?: string): HTMLElement {
  const field = h('input', { class: 'field-input', type: 'text', readonly: true, value });
  return h('div', { class: 'share-row' },
    h('label', { class: 'field' }, h('span', { text: label }), field),
    note ? h('p', { class: 'muted', text: note }) : false,
    h('button', { class: 'button button-small', text: 'Copy', on: { click: () => {
      field.select();
      void navigator.clipboard.writeText(value).then(() => toast('Copied.')).catch(() => toast('Clipboard unavailable. The text is selected.', 'warn'));
    } } }),
  );
}

export async function openShareDialog(doc: MapDocument, retrievedFrom?: string): Promise<void> {
  const handle = dialog('Share this map', { wide: true });
  const packed = await packToHash(doc, retrievedFrom);
  const selfHref = (Array.isArray(doc.links) ? doc.links : []).find((l) => l.rel === 'self')?.href ?? retrievedFrom;
  // The stored capture rides along as a sidecar file — unless the document
  // already names a hosted thumbnail URL, which wins.
  const hasUrlThumbnail = typeof doc.thumbnail === 'string' && doc.thumbnail !== '' && !doc.thumbnail.startsWith('data:');
  const preview = hasUrlThumbnail ? undefined : await previewOf(String(doc.id ?? ''));

  // The spec's exporter conformance: carried fields — held and written back,
  // never shown — MUST be surfaced at export time, distinct from dropped.
  // This client drops nothing; local layers and data-URI thumbnails are
  // handled (and warned about) in `exportable`.
  const carried = carriedFieldNotes(doc);

  handle.body.append(
    h('div', {}, packed.warning ? h('p', { class: 'warn-text', text: packed.warning }) : false),
    copyRow('Link with the document packed in', packed.url, `${packed.length.toLocaleString()} characters. Nothing is uploaded.`),
    selfHref
      ? copyRow('Link to the hosted document', mapUrlLink(selfHref).url, 'Shorter. Tracks the publisher’s copy.')
      : h('p', { class: 'muted', text: 'No `self` link, so no hosted-document link. Download the map, host it, and the ?map= form becomes available.' }),
    ...(carried.length
      ? [h('section', { class: 'check-report' },
          h('h3', { text: 'Carried, not shown' }),
          h('ul', { class: 'issue-list issue-warn' }, ...carried.map((c) => h('li', { text: c }))),
        )]
      : []),
    h('footer', { class: 'dialog-actions' },
      h('button', { class: 'button', text: 'Download .map.json', title: preview ? `Includes the preview as a sidecar: ${sidecarName(doc)}` : undefined, on: { click: () => {
        const warning = download(doc, retrievedFrom, preview);
        if (warning) toast(warning, 'warn', 10000);
        if (preview) toast(`Preview: ${sidecarName(doc)}`, 'info', 6000);
      } } }),
      h('button', { class: 'button', text: 'STAC Item for a maps catalog', on: { click: () => { handle.close(); openStacDialog(doc, retrievedFrom); } } }),
      h('button', { class: 'button button-primary', text: 'Done', on: { click: () => handle.close() } }),
    ),
  );
}

export function openStacDialog(doc: MapDocument, retrievedFrom?: string): void {
  const handle = dialog('Publish in a maps catalog', { wide: true });
  const mapHref = h('input', { class: 'field-input', type: 'url', placeholder: 'https://maps.example.com/my-map.map.json', value: (Array.isArray(doc.links) ? doc.links : []).find((l) => l.rel === 'self')?.href ?? retrievedFrom ?? '' });
  const collection = h('input', { class: 'field-input', type: 'text', value: 'community-maps' });
  const output = h('pre', { class: 'code-block' });

  const regenerate = (): void => {
    const item = mapToStacItem(doc, {
      mapHref: mapHref.value || 'https://example.invalid/map.map.json',
      selfHref: `./${String(doc.id ?? 'map')}.json`,
      collection: collection.value,
      collectionHref: './collection.json',
    });
    output.textContent = JSON.stringify(item, null, 2);
  };
  mapHref.addEventListener('input', regenerate);
  collection.addEventListener('input', regenerate);
  regenerate();

  handle.body.append(
    h('div', { class: 'prose' }, richText('A maps catalog is a STAC Collection whose Items carry one map document each, as an asset with role `map`.')),
    h('label', { class: 'field' }, h('span', { text: 'Where the map document will live' }), mapHref),
    h('label', { class: 'field' }, h('span', { text: 'Maps collection id' }), collection),
    output,
    h('footer', { class: 'dialog-actions' },
      h('button', { class: 'button', text: 'Copy JSON', on: { click: () => void navigator.clipboard.writeText(output.textContent ?? '').then(() => toast('Copied.')) } }),
      h('button', { class: 'button button-primary', text: 'Close', on: { click: () => handle.close() } }),
    ),
  );
}

// --- lineage ---------------------------------------------------------------

export function openLineageDialog(doc: MapDocument, onOpenMap: (url: string) => void): void {
  const handle = dialog('Where this map came from', { wide: true });
  const entries = lineage(doc);
  const forks = entries.filter((e) => e.rel === 'derived_from');
  const uses = entries.filter((e) => e.rel === 'uses');

  handle.body.append(
    h('section', { class: 'lineage-section' },
      h('h3', { text: 'Forked from' }),
      forks.length
        ? h('ul', { class: 'lineage-list' }, ...forks.map((entry) =>
            h('li', {},
              h('a', { href: entry.href, target: '_blank', rel: 'noreferrer', class: 'break', text: entry.title ?? entry.href }),
              h('button', { class: 'button button-small', text: 'Open here', on: { click: () => { handle.close(); onOpenMap(entry.href); } } }),
            ),
          ))
        : h('p', { class: 'muted', text: 'Nothing: this map is an original.' }),
    ),
    h('section', { class: 'lineage-section' },
      h('h3', { text: 'Datasets it uses' }),
      uses.length
        ? h('ul', { class: 'lineage-list' }, ...uses.map((entry) =>
            h('li', {},
              h('a', { href: entry.href, target: '_blank', rel: 'noreferrer', class: 'break', text: entry.title ?? entry.href }),
              entry.type ? h('span', { class: 'chip chip-quiet', text: entry.type }) : false,
            ),
          ))
        : h('p', { class: 'muted', text: 'No layer carries a `provenance` object, so the map cannot say which datasets it uses.' }),
    ),
    h('footer', { class: 'dialog-actions' }, h('button', { class: 'button button-primary', text: 'Close', on: { click: () => handle.close() } })),
  );
}

// --- map metadata ----------------------------------------------------------

export function openMetadataDialog(doc: MapDocument, onSave: (patch: Record<string, unknown>) => void): void {
  const handle = dialog('About this map', { wide: true });
  const title = h('input', { class: 'field-input', type: 'text', value: doc.title });
  const description = h('textarea', { class: 'field-input', rows: '5' });
  description.value = doc.description ?? '';
  const attribution = h('input', { class: 'field-input', type: 'text', value: doc.attribution ?? '' });
  const license = h('input', { class: 'field-input', type: 'text', value: doc.license ?? '', placeholder: 'SPDX identifier, e.g. CC-BY-4.0' });
  const keywords = h('input', { class: 'field-input', type: 'text', value: (doc.keywords ?? []).join(', ') });

  const check = validateMapDocument(doc);
  const unresolved = unresolvedReferences(doc);

  handle.body.append(
    h('label', { class: 'field' }, h('span', { text: 'Title' }), title),
    h('label', { class: 'field' }, h('span', { text: 'Description (CommonMark)' }), description),
    h('label', { class: 'field' }, h('span', { text: 'Attribution' }), attribution),
    h('label', { class: 'field' }, h('span', { text: 'Licence' }), license),
    h('label', { class: 'field' }, h('span', { text: 'Keywords (comma separated)' }), keywords),
    h('section', { class: 'check-report' },
      h('h3', { text: 'Conformance' }),
      check.errors.length
        ? h('ul', { class: 'issue-list issue-error' }, ...check.errors.map((e) => h('li', { text: `${e.path}: ${e.message}` })))
        : h('p', { class: 'ok-text', text: `Valid against Cloud-Native Map ${doc.map_version}.` }),
      check.warnings.length ? h('ul', { class: 'issue-list issue-warn' }, ...check.warnings.map((w) => h('li', { text: `${w.path}: ${w.message}` }))) : false,
      unresolved.length
        ? h('ul', { class: 'issue-list issue-warn' }, ...unresolved.map((u) => h('li', { text: `still relative, with no base to resolve it: ${u}` })))
        : false,
    ),
    h('footer', { class: 'dialog-actions' },
      h('button', { class: 'button', text: 'Cancel', on: { click: () => handle.close() } }),
      h('button', { class: 'button button-primary', text: 'Save', on: { click: () => {
        const words = keywords.value.split(',').map((k) => k.trim()).filter(Boolean);
        onSave({
          title: title.value.trim() || doc.title,
          ...(description.value.trim() ? { description: description.value } : { description: undefined }),
          ...(attribution.value.trim() ? { attribution: attribution.value.trim() } : { attribution: undefined }),
          ...(license.value.trim() ? { license: license.value.trim() } : { license: undefined }),
          ...(words.length ? { keywords: words } : { keywords: undefined }),
        });
        handle.close();
      } } }),
    ),
  );
}

// --- open a map URL --------------------------------------------------------

export function openUrlDialog(onOpen: (url: string) => void): void {
  const handle = dialog('Open a map document');
  const input = h('input', { class: 'field-input', type: 'url', placeholder: 'https://…/something.map.json', autofocus: true });
  handle.body.append(
    h('p', { class: 'muted', text: 'A URL serving a Cloud-Native Map document.' }),
    h('label', { class: 'field' }, h('span', { text: 'URL' }), input),
    h('footer', { class: 'dialog-actions' },
      h('button', { class: 'button', text: 'Cancel', on: { click: () => handle.close() } }),
      h('button', { class: 'button button-primary', text: 'Open', on: { click: () => {
        if (!input.value.trim()) return;
        onOpen(input.value.trim());
        handle.close();
      } } }),
    ),
  );
}

export function openCollectionsHint(): CatalogCollection[] {
  return [];
}
