// "Add a layer by URL" — including the legacy protocols.
//
// For a data source the app offers style EDITING afterwards. For WMTS, WMS and
// OGC API — Tiles there is nothing to edit client-side: the server draws the
// pixels. What those get instead is style SELECTION, read off the service's own
// capabilities or tileset document.

import { SOURCE_TYPES, type Layer, type Source, type SourceType } from '@cng-map-remix/map-doc';
import { dialog, h, toast } from '../dom.ts';
import { pmtilesVectorLayers } from '../sources.ts';

const LABELS: Record<SourceType, string> = {
  pmtiles: 'PMTiles archive',
  tilejson: 'TileJSON',
  xyz: 'XYZ tiles',
  'ogc-tiles': 'OGC API — Tiles tileset',
  cog: 'Cloud-Optimized GeoTIFF',
  geojson: 'GeoJSON',
  geoparquet: 'GeoParquet',
  flatgeobuf: 'FlatGeobuf',
  wms: 'WMS',
  wmts: 'WMTS',
  'maplibre-style': 'MapLibre style (whole)',
  local: 'Local file placeholder',
};

/** Types it makes sense to add by URL — a `local` source has no URL to add. */
const ADDABLE = SOURCE_TYPES.filter((t) => t !== 'local');

/** What a URL most likely is, from its path. */
export function guessType(url: string): SourceType | undefined {
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  })();
  if (/\{z\}/.test(url)) return 'xyz';
  if (path.endsWith('.pmtiles')) return 'pmtiles';
  if (path.endsWith('.fgb')) return 'flatgeobuf';
  if (path.endsWith('.parquet') || path.endsWith('.geoparquet')) return 'geoparquet';
  if (path.endsWith('.geojson')) return 'geojson';
  if (path.endsWith('.tif') || path.endsWith('.tiff')) return 'cog';
  if (path.endsWith('tilejson.json') || path.includes('/tilejson')) return 'tilejson';
  if (/wmts/.test(url.toLowerCase())) return 'wmts';
  if (/service=wms|\/wms/.test(url.toLowerCase())) return 'wms';
  if (path.endsWith('style.json') || path.includes('/styles/')) return 'maplibre-style';
  return undefined;
}

export interface WmtsCapability {
  layers: { id: string; title: string; styles: { id: string; isDefault: boolean }[]; tileMatrixSets: string[] }[];
}

/** Read a WMTS GetCapabilities document for its layers, styles and matrix sets. */
export async function probeWmts(href: string): Promise<WmtsCapability> {
  const url = new URL(href);
  url.searchParams.set('SERVICE', 'WMTS');
  url.searchParams.set('REQUEST', 'GetCapabilities');
  url.searchParams.set('VERSION', '1.0.0');
  const response = await fetch(url.toString());
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
  if (xml.querySelector('parsererror')) throw new Error('the capabilities document is not XML');
  const layers = [...xml.getElementsByTagNameNS('*', 'Layer')].map((node) => {
    const id = node.getElementsByTagNameNS('*', 'Identifier')[0]?.textContent?.trim() ?? '';
    const title = node.getElementsByTagNameNS('*', 'Title')[0]?.textContent?.trim() ?? id;
    const styles = [...node.getElementsByTagNameNS('*', 'Style')].map((styleNode) => ({
      id: styleNode.getElementsByTagNameNS('*', 'Identifier')[0]?.textContent?.trim() ?? 'default',
      isDefault: styleNode.getAttribute('isDefault') === 'true',
    }));
    const tileMatrixSets = [...node.getElementsByTagNameNS('*', 'TileMatrixSetLink')]
      .map((link) => link.getElementsByTagNameNS('*', 'TileMatrixSet')[0]?.textContent?.trim() ?? '')
      .filter(Boolean);
    return { id, title, styles: styles.length ? styles : [{ id: 'default', isDefault: true }], tileMatrixSets };
  });
  if (!layers.length) throw new Error('no layers advertised');
  return { layers };
}

export interface AddLayerResult {
  layer: Layer;
}

/**
 * Finish a pmtiles source with what the archive itself knows. The spec makes
 * `data_type` REQUIRED on a pmtiles source, and a vector archive's
 * `source_layers` are what let another client bind a style — or apply the
 * default portrayal — without reading the archive, so both are written into
 * the document at add time rather than discovered again by every reader.
 *
 * An explicit Vector/Raster choice in the dialog wins over the probe; the
 * probe fills the field when the choice was left at Unknown. With no choice
 * and no readable archive there is nothing valid to write, and the add is
 * refused with the returned message.
 */
export function completedPmtilesSource(
  source: Record<string, unknown>,
  probe: { names: string[] | null; raster: boolean } | null,
): { source?: Record<string, unknown>; error?: string } {
  const chosen = source['data_type'] as string | undefined;
  const dataType = chosen ?? (probe ? (probe.raster ? 'raster' : 'vector') : undefined);
  if (!dataType) return { error: 'The archive could not be read. Pick Vector or Raster under “Data type”.' };
  const out: Record<string, unknown> = { ...source, data_type: dataType };
  if (dataType === 'vector' && probe?.names?.length) out['source_layers'] = probe.names;
  return { source: out };
}

/** Probe the archive and complete the source; `null` means the add is refused. */
async function finishPmtilesLayer(layer: Layer): Promise<Layer | null> {
  const source = layer.source as unknown as Record<string, unknown>;
  // An explicit Raster choice needs nothing from the archive.
  if (source['data_type'] === 'raster') return layer;
  let probe: { names: string[] | null; raster: boolean } | null = null;
  try {
    probe = await pmtilesVectorLayers(source['href'] as string);
  } catch {
    probe = null;
  }
  const completed = completedPmtilesSource(source, probe);
  if (!completed.source) {
    toast(completed.error as string, 'error', 9000);
    return null;
  }
  return { ...layer, source: completed.source as unknown as Source };
}

const slug = (text: string): string => text.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'layer';

export function openAddLayerDialog(existingIds: Set<string>, onAdd: (layer: Layer) => void): void {
  const handle = dialog('Add a layer by URL', { wide: true });

  const href = h('input', { class: 'field-input', type: 'url', placeholder: 'https://…', autofocus: true });
  const type = h('select', { class: 'field-input' },
    h('option', { value: '', text: 'Detect from URL' }),
    ...ADDABLE.map((t) => h('option', { value: t, text: LABELS[t] })),
  );
  const title = h('input', { class: 'field-input', type: 'text', placeholder: 'Optional title' });
  const attribution = h('input', { class: 'field-input', type: 'text', placeholder: 'Credit line' });
  const dataType = h('select', { class: 'field-input' },
    h('option', { value: '', text: 'Unknown' }),
    h('option', { value: 'vector', text: 'Vector (styleable)' }),
    h('option', { value: 'raster', text: 'Raster (imagery)' }),
  );
  const serviceFields = h('div', { class: 'field-group' });
  const detected = h('p', { class: 'muted' });

  const dataTypeRow = h('label', { class: 'field', hidden: true }, h('span', { text: 'Data type' }), dataType);

  let probed: WmtsCapability | null = null;

  const currentType = (): SourceType | undefined => (type.value ? (type.value as SourceType) : guessType(href.value));

  const renderServiceFields = (): void => {
    const kind = currentType();
    serviceFields.replaceChildren();
    dataTypeRow.hidden = !(kind === 'pmtiles' || kind === 'tilejson' || kind === 'ogc-tiles');
    detected.textContent = kind ? `Read as ${LABELS[kind]}.` : 'Type not detected. Pick one above.';

    if (kind === 'wms') {
      const layers = h('input', { class: 'field-input', type: 'text', placeholder: 'layer1,layer2' });
      const styles = h('input', { class: 'field-input', type: 'text', placeholder: 'Server default' });
      layers.dataset['role'] = 'wms-layers';
      styles.dataset['role'] = 'wms-styles';
      serviceFields.append(
        h('p', { class: 'muted', text: 'Server-rendered. Style selection only.' }),
        h('label', { class: 'field' }, h('span', { text: 'LAYERS' }), layers),
        h('label', { class: 'field' }, h('span', { text: 'STYLES' }), styles),
      );
    } else if (kind === 'wmts') {
      const select = h('select', { class: 'field-input' }, h('option', { value: '', text: 'Probe to list layers' }));
      const styleSelect = h('select', { class: 'field-input' }, h('option', { value: 'default', text: 'default' }));
      const matrixSelect = h('select', { class: 'field-input' }, h('option', { value: 'WebMercatorQuad', text: 'WebMercatorQuad' }));
      select.dataset['role'] = 'wmts-layer';
      styleSelect.dataset['role'] = 'wmts-style';
      matrixSelect.dataset['role'] = 'wmts-matrix';
      const probe = h('button', { class: 'button', type: 'button', text: 'Probe capabilities' });
      probe.addEventListener('click', async () => {
        probe.disabled = true;
        probe.textContent = 'Reading…';
        try {
          probed = await probeWmts(href.value);
          select.replaceChildren(...probed.layers.map((l) => h('option', { value: l.id, text: `${l.title} (${l.id})` })));
          const first = probed.layers[0];
          if (first) {
            styleSelect.replaceChildren(...first.styles.map((s) => h('option', { value: s.id, text: s.isDefault ? `${s.id} (default)` : s.id })));
            matrixSelect.replaceChildren(...(first.tileMatrixSets.length ? first.tileMatrixSets : ['WebMercatorQuad']).map((m) => h('option', { value: m, text: m })));
          }
          toast(`${probed.layers.length} layers advertised.`, 'info');
        } catch (cause) {
          toast(`Capabilities unreadable (${(cause as Error).message}). Enter the layer by hand.`, 'warn', 9000);
          select.replaceChildren(h('option', { value: '', text: 'Enter a layer name' }));
          const manual = h('input', { class: 'field-input', type: 'text', placeholder: 'Layer identifier' });
          manual.dataset['role'] = 'wmts-layer';
          select.replaceWith(manual);
        } finally {
          probe.disabled = false;
          probe.textContent = 'Probe capabilities';
        }
      });
      select.addEventListener('change', () => {
        const found = probed?.layers.find((l) => l.id === select.value);
        if (!found) return;
        styleSelect.replaceChildren(...found.styles.map((s) => h('option', { value: s.id, text: s.isDefault ? `${s.id} (default)` : s.id })));
        matrixSelect.replaceChildren(...(found.tileMatrixSets.length ? found.tileMatrixSets : ['WebMercatorQuad']).map((m) => h('option', { value: m, text: m })));
      });
      serviceFields.append(
        h('p', { class: 'muted', text: 'Server-rendered tiles. Style selection only.' }),
        h('div', { class: 'field-inline' }, probe),
        h('label', { class: 'field' }, h('span', { text: 'Layer' }), select),
        h('label', { class: 'field' }, h('span', { text: 'Style' }), styleSelect),
        h('label', { class: 'field' }, h('span', { text: 'Tile matrix set' }), matrixSelect),
      );
    } else if (kind === 'ogc-tiles') {
      const matrix = h('input', { class: 'field-input', type: 'text', placeholder: 'WebMercatorQuad' });
      matrix.dataset['role'] = 'ogc-matrix';
      serviceFields.append(
        h('p', { class: 'muted', text: 'The tileset document supplies the tile template.' }),
        h('label', { class: 'field' }, h('span', { text: 'Tile matrix set' }), matrix),
      );
    } else if (kind === 'xyz') {
      const format = h('select', { class: 'field-input' },
        h('option', { value: 'png', text: 'png (raster)' }),
        h('option', { value: 'jpeg', text: 'jpeg (raster)' }),
        h('option', { value: 'webp', text: 'webp (raster)' }),
        h('option', { value: 'mvt', text: 'mvt (vector)' }),
      );
      format.dataset['role'] = 'xyz-format';
      const maxZoom = h('input', { class: 'field-input', type: 'number', min: '0', max: '24', placeholder: 'Highest zoom with tiles' });
      maxZoom.dataset['role'] = 'xyz-maxzoom';
      serviceFields.append(
        h('label', { class: 'field' }, h('span', { text: 'Tile format' }), format),
        h('label', { class: 'field' }, h('span', { text: 'Max tile zoom' }), maxZoom),
      );
    }
  };

  href.addEventListener('input', renderServiceFields);
  type.addEventListener('change', renderServiceFields);
  renderServiceFields();

  const field = (role: string): HTMLInputElement | HTMLSelectElement | null => serviceFields.querySelector(`[data-role="${role}"]`);

  const build = (): Layer | null => {
    const url = href.value.trim();
    if (!/^https?:\/\//i.test(url)) {
      toast('An absolute http(s) URL is required.', 'error');
      return null;
    }
    const kind = currentType();
    if (!kind) {
      toast('Source type required.', 'error');
      return null;
    }
    const base: Record<string, unknown> = { type: kind, href: url };
    if (kind === 'pmtiles' || kind === 'tilejson' || kind === 'ogc-tiles') {
      if (dataType.value) base['data_type'] = dataType.value;
    }
    if (kind === 'ogc-tiles') {
      const matrix = (field('ogc-matrix') as HTMLInputElement | null)?.value.trim();
      if (matrix) base['tile_matrix_set'] = matrix;
    }
    if (kind === 'xyz') {
      base['format'] = (field('xyz-format') as HTMLSelectElement | null)?.value ?? 'png';
      const max = (field('xyz-maxzoom') as HTMLInputElement | null)?.value;
      if (max) base['max_tile_zoom'] = Number(max);
    }
    if (kind === 'wms') {
      const layers = ((field('wms-layers') as HTMLInputElement | null)?.value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!layers.length) {
        toast('WMS: at least one LAYERS value required.', 'error');
        return null;
      }
      base['layers'] = layers;
      const styles = ((field('wms-styles') as HTMLInputElement | null)?.value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (styles.length) base['styles'] = styles;
      base['transparent'] = true;
    }
    if (kind === 'wmts') {
      const layer = (field('wmts-layer') as HTMLInputElement | HTMLSelectElement | null)?.value.trim();
      if (!layer) {
        toast('WMTS: layer identifier required.', 'error');
        return null;
      }
      base['layer'] = layer;
      const style = (field('wmts-style') as HTMLSelectElement | null)?.value;
      if (style) base['style'] = style;
      const matrix = (field('wmts-matrix') as HTMLSelectElement | null)?.value;
      if (matrix) base['tile_matrix_set'] = matrix;
    }

    const name = title.value.trim() || (() => {
      try {
        return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() ?? 'Layer');
      } catch {
        return 'Layer';
      }
    })();
    let id = slug(name);
    let n = 2;
    while (existingIds.has(id)) id = `${slug(name)}-${n++}`;

    return {
      id,
      title: name,
      ...(attribution.value.trim() ? { attribution: attribution.value.trim() } : {}),
      source: base as Source,
    };
  };

  handle.body.append(
    h('label', { class: 'field' }, h('span', { text: 'URL' }), href),
    h('label', { class: 'field' }, h('span', { text: 'Source type' }), type),
    detected,
    dataTypeRow,
    serviceFields,
    h('label', { class: 'field' }, h('span', { text: 'Title' }), title),
    h('label', { class: 'field' }, h('span', { text: 'Attribution' }), attribution),
    h('footer', { class: 'dialog-actions' },
      h('button', { class: 'button', text: 'Cancel', on: { click: () => handle.close() } }),
      h('button', { class: 'button button-primary', text: 'Add layer', on: { click: async (event) => {
        const layer = build();
        if (!layer) return;
        let finished: Layer | null = layer;
        if (layer.source.type === 'pmtiles') {
          const button = event.currentTarget as HTMLButtonElement;
          button.disabled = true;
          button.textContent = 'Reading archive…';
          try {
            finished = await finishPmtilesLayer(layer);
          } finally {
            button.disabled = false;
            button.textContent = 'Add layer';
          }
        }
        if (!finished) return;
        onAdd(finished);
        handle.close();
      } } }),
    ),
  );
}
