/**
 * The basemap: step 1 of the spec's rendering algorithm.
 *
 * MapLibre GL draws the basemap and nothing else in this implementation, so
 * this module's whole job is to turn a basemap Layer Object into a MapLibre
 * style and find the *label boundary* — the insertion point that `slot`
 * refers to.
 */

import type { Diagnostic, MapDocument, MapLayer, Source } from './types.js';
import { fillWmtsTemplate } from './sources/tiles.js';

export interface BasemapResult {
  /** A MapLibre style object, ready for `new Map({style})`. */
  style: Record<string, unknown>;
  /**
   * The id of the first basemap style layer at or after the label boundary.
   * In interleaved mode this is the `beforeId` for `slot: "below-labels"`.
   * Undefined when the basemap has no labels, in which case below-labels and
   * above-labels are indistinguishable.
   */
  labelBoundaryLayerId?: string;
  /** Index of the label boundary in the style's `layers` array. */
  labelBoundaryIndex: number;
  diagnostics: Diagnostic[];
}

/** Keys of a `maplibre-style` basemap the spec says to ignore. */
export const BASEMAP_KEYS_IGNORED = [
  'center',
  'zoom',
  'bearing',
  'pitch',
  'projection',
  'terrain',
  'sky',
  'light'
] as const;

const EMPTY_STYLE = {
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#e8e4df' } }]
};

export async function buildBasemapStyle(
  doc: MapDocument,
  fetcher: (url: string) => Promise<Response> = fetch
): Promise<BasemapResult> {
  const diagnostics: Diagnostic[] = [];
  const basemap = doc.basemap;

  if (!basemap) {
    // "a map with no layers and no basemap is a valid blank canvas".
    return withBoundary({ ...EMPTY_STYLE }, diagnostics, applyMapLibreExtension(doc, diagnostics));
  }

  const source = basemap.source;
  let style: Record<string, unknown> | null = null;

  switch (source.type) {
    case 'maplibre-style': {
      const res = await fetcher(source.href!);
      if (!res.ok) {
        diagnostics.push({
          scope: basemap.id,
          kind: 'failed',
          construct: 'maplibre-style',
          message: `could not fetch basemap style ${source.href}: ${res.status} ${res.statusText}`
        });
        style = { ...EMPTY_STYLE };
        break;
      }
      const sheet = (await res.json()) as Record<string, unknown>;
      const present = BASEMAP_KEYS_IGNORED.filter((k) => k in sheet);
      for (const k of present) delete sheet[k];
      if (present.length > 0) {
        diagnostics.push({
          scope: basemap.id,
          kind: 'loaded',
          construct: 'basemap style keys',
          message: `ignored per the rendering algorithm: ${present.join(', ')}`
        });
      }
      style = sheet;
      break;
    }

    case 'xyz': {
      style = rasterStyle(
        [expandServers(source.href!, (source as { servers?: string[] }).servers)],
        source as Record<string, unknown>,
        basemap
      );
      if ((source as { format?: string }).format === 'mvt') {
        diagnostics.push({
          scope: basemap.id,
          kind: 'skipped',
          construct: 'xyz/mvt basemap',
          message:
            'a vector-tile basemap carries no style of its own. The spec forbids `style` on ' +
            'the basemap in practice (there is no stylesheet to apply), so a blank canvas is ' +
            'used. Publish such a basemap as a `maplibre-style` source instead.'
        });
        style = { ...EMPTY_STYLE };
      }
      break;
    }

    case 'pmtiles': {
      if ((source as { data_type?: string }).data_type === 'vector') {
        diagnostics.push({
          scope: basemap.id,
          kind: 'skipped',
          construct: 'pmtiles vector basemap',
          message: 'a vector PMTiles archive as basemap has no stylesheet; use `maplibre-style`'
        });
        style = { ...EMPTY_STYLE };
        break;
      }
      style = rasterStyle([`pmtiles://${source.href}`], source as Record<string, unknown>, basemap);
      break;
    }

    case 'tilejson': {
      style = {
        version: 8,
        sources: { basemap: { type: 'raster', url: source.href, tileSize: 256 } },
        layers: [
          {
            id: 'basemap',
            type: 'raster',
            source: 'basemap',
            paint: { 'raster-opacity': basemap.opacity ?? 1 }
          }
        ]
      };
      if ((source as { data_type?: string }).data_type === 'vector') {
        diagnostics.push({
          scope: basemap.id,
          kind: 'skipped',
          construct: 'tilejson vector basemap',
          message: 'a vector TileJSON basemap has no stylesheet; use `maplibre-style`'
        });
        style = { ...EMPTY_STYLE };
      }
      break;
    }

    case 'wms': {
      const s = source as { href: string; layers: string[]; format?: string; transparent?: boolean };
      const sep = s.href.includes('?') ? '&' : '?';
      const url =
        `${s.href}${sep}service=WMS&request=GetMap&version=1.3.0&crs=EPSG:3857` +
        `&layers=${encodeURIComponent(s.layers.join(','))}` +
        `&format=${encodeURIComponent(s.format ?? 'image/png')}` +
        `&transparent=${s.transparent ?? false}&width=256&height=256&bbox={bbox-epsg-3857}`;
      style = rasterStyle([url], source as Record<string, unknown>, basemap);
      diagnostics.push({
        scope: basemap.id,
        kind: 'approximated',
        construct: 'wms',
        message:
          'the WMS request is synthesised at WMS 1.3.0 / EPSG:3857 / 256px without reading ' +
          'GetCapabilities, so the server may reject unsupported CRS, format or dimension values'
      });
      break;
    }

    case 'wmts': {
      // A `template` is the spec's way out of the capabilities fetch, and it
      // works for a basemap exactly as it does for an overlay.
      const s = source as {
        template?: string;
        layer?: string;
        style?: string;
        tile_matrix_set?: string;
        dimensions?: Record<string, string>;
      };
      const filled = s.template ? fillWmtsTemplate(s.template, s) : null;
      const tms = s.tile_matrix_set ?? 'WebMercatorQuad';
      if (!filled || filled.unresolved.length > 0 || !/^(WebMercatorQuad|GoogleMapsCompatible)/i.test(tms)) {
        diagnostics.push({
          scope: basemap.id,
          kind: 'skipped',
          construct: 'wmts',
          message: !s.template
            ? 'this `wmts` basemap gives no `template`, so resolving it needs a GetCapabilities ' +
              'fetch and XML parse this implementation does not do; blank canvas used'
            : filled && filled.unresolved.length > 0
              ? `the \`template\` has unfilled placeholder(s) ${filled.unresolved.join(', ')}; ` +
                'blank canvas used'
              : `tile matrix set "${tms}" is not the Web Mercator quadtree; blank canvas used`
        });
        style = { ...EMPTY_STYLE };
        break;
      }
      const level = /_Level(\d+)\b/i.exec(tms);
      style = rasterStyle(
        [filled.url],
        { ...(source as Record<string, unknown>), max_tile_zoom: level ? Number(level[1]) : undefined },
        basemap
      );
      diagnostics.push({
        scope: basemap.id,
        kind: 'loaded',
        construct: 'wmts.template',
        message:
          'used the RESTful `template` and skipped GetCapabilities; ' +
          `{TileMatrix}/{TileRow}/{TileCol} map onto {z}/{y}/{x} of the ${tms} matrix set.`
      });
      break;
    }

    case 'ogc-tiles': {
      diagnostics.push({
        scope: basemap.id,
        kind: 'skipped',
        construct: source.type,
        message:
          `resolving a ${source.type} basemap needs a capabilities/tileset document fetch and ` +
          'tile-matrix-set arithmetic that this implementation does not do; blank canvas used'
      });
      style = { ...EMPTY_STYLE };
      break;
    }

    default: {
      diagnostics.push({
        scope: basemap.id,
        kind: 'skipped',
        construct: source.type,
        message: `source type '${source.type}' cannot be a basemap in this implementation`
      });
      style = { ...EMPTY_STYLE };
    }
  }

  if (basemap.attribution) {
    attachAttribution(style, basemap.attribution);
  }

  return withBoundary(style, diagnostics, applyMapLibreExtension(doc, diagnostics));
}

function withBoundary(
  style: Record<string, unknown>,
  diagnostics: Diagnostic[],
  extension: Record<string, unknown>
): BasemapResult {
  const layers = (style.layers as Array<Record<string, unknown>>) ?? [];
  const { index, id } = findLabelBoundary(layers);
  return {
    style: { ...style, ...extension },
    labelBoundaryLayerId: id,
    labelBoundaryIndex: index,
    diagnostics
  };
}

/** The reserved id a basemap style uses to declare where its labels begin. */
export const LABEL_BOUNDARY_ID = 'cng:label-boundary';

/**
 * The label boundary: the layer overlay style layers are inserted before.
 *
 * A style-declared boundary wins. "Clients that interleave insert overlay
 * layers immediately before this layer when present, and MUST prefer it to the
 * `text-field` heuristic. Clients MUST locate it by its id, and MUST NOT
 * locate it by position or index." This client interleaves (deck.gl inside
 * MapLibre's layer stack, with `beforeId`), so that MUST applies here — the
 * boundary is looked up by id, never by counting layers.
 *
 * Failing that, the heuristic: "the index of the basemap style's first
 * `symbol` layer whose layout has a `text-field`, falling back to the first
 * `symbol` layer, else the end".
 */
export function findLabelBoundary(
  layers: Array<Record<string, unknown>>
): { index: number; id?: string } {
  const declared = layers.findIndex((l) => l.id === LABEL_BOUNDARY_ID);
  if (declared !== -1) return { index: declared, id: LABEL_BOUNDARY_ID };

  let firstSymbol = -1;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i]!;
    if (l.type !== 'symbol') continue;
    if (firstSymbol === -1) firstSymbol = i;
    const layout = l.layout as Record<string, unknown> | undefined;
    if (layout && 'text-field' in layout) return { index: i, id: String(l.id) };
  }
  if (firstSymbol !== -1) return { index: firstSymbol, id: String(layers[firstSymbol]!.id) };
  return { index: layers.length, id: undefined };
}

/**
 * What to report about overlay placement, once per map.
 *
 * Overlaid (non-interleaved) mode is the architecture the spec's "degraded
 * placement" section measured in this very client: deck.gl composites in its
 * own canvas above the basemap's, so every overlay covers every basemap
 * label and `below-labels` cannot be honoured at any level of care.
 *
 * **No basemap, nothing to report.** "With no `basemap` in the document there
 * are no labels for `below-labels` to be below, so placing every overlay
 * above the whole (empty) basemap loses nothing and no degradation is owed: a
 * client MUST NOT report `slot` degraded on a basemap-less map." The
 * interleaved no-boundary note goes with it — on a blank canvas there is no
 * boundary to miss, and a report that fires on every basemap-less map is one
 * readers learn to ignore.
 */
export function placementDiagnostics(
  doc: MapDocument,
  interleaved: boolean,
  labelBoundaryLayerId?: string
): Diagnostic[] {
  if (!doc.basemap) return [];

  if (!interleaved) {
    return [
      {
        scope: 'map',
        kind: 'approximated',
        construct: 'slot',
        message:
          'overlaid mode: deck.gl draws in a separate canvas above the whole MapLibre map, so ' +
          'every overlay sits above basemap labels. `slot: "below-labels"` — the spec default — ' +
          'cannot be honoured at all in this mode.'
      }
    ];
  }

  if (!labelBoundaryLayerId) {
    return [
      {
        scope: 'map',
        kind: 'loaded',
        construct: 'slot',
        message:
          'the basemap style has no labelled symbol layer, so there is no label boundary and ' +
          '`below-labels` and `above-labels` are indistinguishable.'
      }
    ];
  }

  return [];
}

function rasterStyle(
  tiles: string[],
  source: Record<string, unknown>,
  basemap: MapLayer
): Record<string, unknown> {
  const bounds = source.bounds as number[] | undefined;
  return {
    version: 8,
    sources: {
      basemap: {
        type: 'raster',
        tiles,
        tileSize: 256,
        scheme: source.scheme === 'tms' ? 'tms' : 'xyz',
        minzoom: source.min_tile_zoom ?? 0,
        maxzoom: source.max_tile_zoom ?? 22,
        ...(bounds ? { bounds } : {})
      }
    },
    layers: [
      {
        id: 'basemap',
        type: 'raster',
        source: 'basemap',
        paint: {
          'raster-opacity': basemap.opacity ?? 1,
          ...(basemap['maplibre:paint-overrides'] as Record<string, unknown> | undefined)
        }
      }
    ]
  };
}

/** `{s}` server substitution: MapLibre takes a tiles array, so we expand it. */
function expandServers(template: string, servers?: string[]): string {
  if (!servers || servers.length === 0) return template.replace('{s}', '');
  return template.replace('{s}', servers[0]!);
}

function attachAttribution(style: Record<string, unknown>, attribution: string): void {
  const sources = style.sources as Record<string, Record<string, unknown>> | undefined;
  if (!sources) return;
  for (const s of Object.values(sources)) {
    if (!s.attribution) s.attribution = attribution;
  }
}

/**
 * The `maplibre:` vendor extension, Map scope. Because the basemap really is
 * a MapLibre map here, this implementation can honour terrain, sky, light and
 * the globe projection in full, even though every overlay is drawn by deck.gl.
 */
function applyMapLibreExtension(doc: MapDocument, diagnostics: Diagnostic[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const declared = doc.extensions ?? [];
  const usesExtension = Object.keys(doc).some((k) => k.startsWith('maplibre:'));
  if (usesExtension && !declared.some((u) => u.includes('extensions/maplibre'))) {
    diagnostics.push({
      scope: 'map',
      kind: 'loaded',
      construct: 'extensions',
      message: 'document uses `maplibre:` fields without listing the extension schema in `extensions`'
    });
  }
  if (doc['maplibre:light']) out.light = doc['maplibre:light'];
  if (doc['maplibre:sky']) out.sky = doc['maplibre:sky'];
  if (doc['maplibre:projection']) out.projection = doc['maplibre:projection'];
  if (doc['maplibre:transition']) out.transition = doc['maplibre:transition'];
  if (doc['maplibre:terrain']) {
    const t = doc['maplibre:terrain'];
    out.__terrain = t;
    diagnostics.push({
      scope: 'map',
      kind: 'approximated',
      construct: 'maplibre:terrain',
      message:
        'terrain is applied to the MapLibre basemap, but deck.gl does not drape over it. ' +
        'Measured in this implementation: in INTERLEAVED mode, enabling terrain makes every ' +
        'deck.gl overlay vanish — they are not drawn at all. In OVERLAID mode they are drawn, ' +
        'but flat on the ellipsoid, so they sit visibly offset from the draped basemap. Either ' +
        'way a map document combining `maplibre:terrain` with overlays does not render as ' +
        'authored here. This is the sharpest cost of splitting the renderers.'
    });
  }
  if (doc['maplibre:projection'] && (doc['maplibre:projection'] as { type?: string }).type === 'globe') {
    diagnostics.push({
      scope: 'map',
      kind: 'approximated',
      construct: 'maplibre:projection globe',
      message:
        'the basemap renders on a globe but deck.gl`s MapboxOverlay shares a Web Mercator ' +
        'camera, so overlays do not register with the basemap. Use a flat projection.'
    });
  }
  return out;
}

/** True when the basemap's source type is one MapLibre can draw at all. */
export function isRenderableBasemap(source: Source): boolean {
  return ['maplibre-style', 'xyz', 'pmtiles', 'tilejson', 'wms'].includes(source.type);
}
