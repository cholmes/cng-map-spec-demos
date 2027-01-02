// Official extensions: detection and declaration.
//
// The spec (0.1): "Documents SHOULD list every extension they use; exporters
// MUST." Official extensions own unprefixed field names the core reserves, so
// the fields themselves say which extensions a document uses — this module
// turns that into the identifier list an exporter writes, and into the
// "declared but not implemented here" list a consumer reports at map level.

import type { Layer, MapDocument, Source } from './types.ts';

/** Where every official extension's identifier (its JSON Schema URI) lives. */
export const EXTENSION_BASE = 'https://cholmes.github.io/cng-map-spec/extensions/';

/** The identifier URI of an official extension, from its short name. */
export const extensionUri = (name: string): string => `${EXTENSION_BASE}${name}/schema.json`;

/** Official extensions whose use this library can detect from document fields. */
export const DETECTABLE_EXTENSIONS = ['styles', 'legends', 'popups', 'groups', 'projections', 'provenance', 'alternates', 'ogc-services', 'controls', 'maplibre'] as const;

export type DetectableExtension = (typeof DETECTABLE_EXTENSIONS)[number];

/**
 * The extensions this client implements: it draws styles, legends, popups,
 * groups, lineage, alternates, OGC services and interaction as authored, and
 * for `projections` it reads the fields and reports a non-Web-Mercator
 * display projection `approximated` at map level — the extension's required
 * fallback for a display-only client, so the identifier is recognized, not
 * unknown. The `maplibre` vendor extension is implemented at map level
 * (terrain, sky, light, projection, transition); the layer-level
 * `maplibre:paint-overrides` is carried and reported, not applied.
 */
export const IMPLEMENTED_EXTENSIONS: ReadonlySet<string> = new Set(DETECTABLE_EXTENSIONS.map(extensionUri));

const PROVENANCE_RELS = new Set(['derived_from', 'uses']);

/** Every source in the document, including `alternates` entries. */
function sources(doc: MapDocument): Source[] {
  const out: Source[] = [];
  for (const layer of allLayers(doc)) {
    const source = layer.source;
    if (!source || typeof source !== 'object') continue;
    out.push(source);
    if (Array.isArray(source.alternates)) out.push(...source.alternates.filter((a): a is Source => !!a && typeof a === 'object'));
  }
  return out;
}

function allLayers(doc: MapDocument): Layer[] {
  return [...(doc.basemap ? [doc.basemap] : []), ...(Array.isArray(doc.layers) ? doc.layers : [])];
}

/**
 * Which official extensions the document's own fields use, as identifier
 * URIs, in `DETECTABLE_EXTENSIONS` order. Detection reads the fields each
 * extension owns; a field merely present counts, since consumers honour it.
 */
export function detectExtensions(doc: MapDocument): string[] {
  const layers = allLayers(doc);
  const srcs = sources(doc);
  const links = Array.isArray(doc.links) ? doc.links : [];
  const used: Record<DetectableExtension, boolean> = {
    styles: doc.style_spec !== undefined || layers.some((l) => l.style !== undefined),
    legends: doc.legend !== undefined || layers.some((l) => l.legend !== undefined),
    popups: layers.some((l) => l.popup !== undefined || l.tooltip !== undefined || l.highlight !== undefined),
    groups: (Array.isArray(doc.groups) && doc.groups.length > 0) || layers.some((l) => l.group !== undefined),
    projections: doc.projection !== undefined || srcs.some((s) => s.crs !== undefined),
    provenance: layers.some((l) => l.provenance !== undefined) || links.some((l) => PROVENANCE_RELS.has(l.rel)),
    alternates: srcs.some((s) => Array.isArray(s.alternates) || s.purpose !== undefined),
    'ogc-services': srcs.some((s) => s.type === 'wms' || s.type === 'wmts'),
    controls: doc.interaction !== undefined,
    // A vendor extension owns a prefix rather than field names, so any
    // `maplibre:` key on the map or a layer counts.
    maplibre: Object.keys(doc).some((k) => k.startsWith('maplibre:')) || layers.some((l) => Object.keys(l).some((k) => k.startsWith('maplibre:'))),
  };
  return DETECTABLE_EXTENSIONS.filter((name) => used[name]).map(extensionUri);
}

/**
 * The document with its `extensions` array brought up to date: the detected
 * official identifiers, plus every entry this detector does not manage
 * (vendor extensions, other official ones), in their original order. A
 * detectable identifier no longer used is dropped. Returns a shallow-ish
 * copy; the input is not touched.
 */
export function declareExtensions(doc: MapDocument): MapDocument {
  const detected = detectExtensions(doc);
  const existing = Array.isArray(doc.extensions) ? doc.extensions.filter((e): e is string => typeof e === 'string') : [];
  const kept = existing.filter((e) => !IMPLEMENTED_EXTENSIONS.has(e));
  const declared = [...kept, ...detected.filter((e) => !kept.includes(e))];
  if (declared.length === 0) {
    if (doc.extensions === undefined) return doc;
    const { extensions: _dropped, ...rest } = doc;
    return rest as MapDocument;
  }
  const current = Array.isArray(doc.extensions) ? doc.extensions : [];
  if (current.length === declared.length && declared.every((e, i) => current[i] === e)) return doc;
  return { ...doc, extensions: declared };
}

/**
 * Declared extension identifiers this client does not recognize. These are
 * reported `approximated` at map level: the fields are carried, not drawn.
 */
export function unknownExtensions(doc: MapDocument): string[] {
  const declared = Array.isArray(doc.extensions) ? doc.extensions : [];
  return declared.filter((e): e is string => typeof e === 'string' && !IMPLEMENTED_EXTENSIONS.has(e));
}
