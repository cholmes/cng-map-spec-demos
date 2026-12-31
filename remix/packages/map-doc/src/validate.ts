// Validation of a map document against Cloud-Native Map v0.1.0.
//
// Hand-written rather than driven by json-schema/schema.json, because the
// spec's General rules make validation *tolerant* in a way a JSON Schema is
// not: "Unknown fields MUST be ignored", and a validator "MAY warn on unknown
// source fields but MUST NOT reject them". Several prose rules also have no
// expression in the published schema at all (layer `maxzoom` > `minzoom`,
// `extent.zoom_range` max >= min, layer ids unique *including the
// basemap*, `style` forbidden on an `xyz` source with no `format`).
//
// So the result is errors plus warnings, and only errors mean "do not open".

import {
  DATA_SOURCE_TYPES,
  IMAGERY_SOURCE_TYPES,
  SOURCE_TYPES,
  type Layer,
  type MapDocument,
  type Source,
  type SourceType,
} from './types.ts';
import { normalizeMapDocument } from './normalize.ts';
import { groupParentCycles } from './groups.ts';

export interface Issue {
  path: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: Issue[];
  warnings: Issue[];
}

/** Fields this spec version defines per source type, for the unknown-field warning. */
const KNOWN_SOURCE_FIELDS: Record<SourceType, string[]> = {
  pmtiles: ['data_type', 'source_layers'],
  tilejson: ['data_type'],
  'ogc-tiles': ['data_type', 'tile_matrix_set'],
  xyz: ['format', 'min_tile_zoom', 'max_tile_zoom', 'bounds', 'scheme', 'servers'],
  // The render extension's Render Object minus `assets`; the spec's list ends
  // in "…", so this is the set we understand, not a closed one.
  cog: ['bidx', 'rescale', 'nodata', 'colormap_name', 'colormap', 'color_formula', 'expression', 'resampling', 'title', 'minmax_zoom'],
  geojson: ['data'],
  geoparquet: [],
  flatgeobuf: [],
  wms: ['layers', 'styles', 'format', 'transparent', 'dimensions'],
  // `template` is the way to avoid the capabilities fetch, `format` the parity
  // field with `wms`; both are spec fields and neither is an unknown.
  wmts: ['layer', 'style', 'format', 'tile_matrix_set', 'template', 'dimensions'],
  'maplibre-style': [],
  local: ['name', 'media_type', 'size'],
};

const AUTH_SCHEMES = ['none', 'query-param', 'header', 'referrer-restricted', 'oauth'];
const PURPOSES = ['primary', 'faster', 'fallback', 'lower-fidelity', 'rendered'];
const INTERACTION_FIELDS = ['scroll_zoom', 'drag_pan', 'drag_rotate', 'touch_zoom', 'touch_rotate', 'keyboard'];

/** The spec: a data-URI thumbnail "SHOULD be at most 8 kB". */
export const THUMBNAIL_WARN_BYTES = 8_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isString = (v: unknown): v is string => typeof v === 'string';

function checkBBox(value: unknown, path: string, errors: Issue[]): void {
  if (!Array.isArray(value) || (value.length !== 4 && value.length !== 6) || !value.every(isNumber)) {
    errors.push({ path, message: 'bbox must be an array of 4 or 6 finite numbers (WGS 84, as in STAC)' });
  }
}

function checkZoom(value: unknown, path: string, errors: Issue[]): void {
  if (!isNumber(value) || value < 0 || value > 24) errors.push({ path, message: 'must be a number between 0 and 24' });
}

/**
 * Whether a `style` object may legally be present for this source.
 *
 * SPEC NOTE: for `pmtiles`/`tilejson`/`ogc-tiles`, `data_type` is only
 * RECOMMENDED, so an unannotated source cannot be rejected — nothing but a
 * fetch could settle it. For `xyz` the prose says the default is raster, which
 * the published schema does NOT encode (its `if` forbids `style` only when
 * `format` is explicitly png/jpeg/webp). This follows the prose: an `xyz`
 * source is styleable only with `format: "mvt"`.
 */
export function styleApplies(source: Source): boolean {
  const type = source.type;
  // A `local` source's data is unseen by definition; a style cannot be rejected.
  if (type === 'local') return true;
  if ((IMAGERY_SOURCE_TYPES as readonly string[]).includes(type)) return false;
  if (type === 'pmtiles' || type === 'tilejson' || type === 'ogc-tiles') return source['data_type'] !== 'raster';
  if (type === 'xyz') return source['format'] === 'mvt';
  return (DATA_SOURCE_TYPES as readonly string[]).includes(type);
}

function validateSource(source: unknown, path: string, errors: Issue[], warnings: Issue[]): void {
  if (!isObject(source)) {
    errors.push({ path, message: 'source must be an object' });
    return;
  }
  const type = source['type'];
  if (!isString(type)) {
    errors.push({ path: `${path}.type`, message: 'source.type is required' });
    return;
  }
  if (!SOURCE_TYPES.includes(type as SourceType)) {
    // "A client that does not support a source type SHOULD skip the layer and
    // inform the user, and MUST NOT fail the whole map." A type this version
    // does not define is the same case: the layer is reported `skipped`, the
    // document opens.
    warnings.push({
      path: `${path}.type`,
      message: `not a source type map_version 0.1.0 defines (${SOURCE_TYPES.join(', ')}); the layer is skipped, not the document`,
    });
    return;
  }
  const t = type as SourceType;
  const href = source['href'];
  if (t === 'geojson') {
    if (!isString(href) && !isObject(source['data'])) errors.push({ path, message: 'a geojson source needs href or an inline data object' });
  } else if (t === 'local') {
    if (!isString(source['name']) || source['name'] === '') errors.push({ path: `${path}.name`, message: 'a local source requires name: the file the reader must supply' });
    warnings.push({ path, message: 'a local source is valid in a working document; a published document MUST NOT contain one' });
  } else if (!isString(href) || href === '') {
    errors.push({ path: `${path}.href`, message: 'href is required for this source type' });
  }
  if (source['crs'] !== undefined && !isString(source['crs'])) {
    errors.push({ path: `${path}.crs`, message: 'crs must be an authority-code string, e.g. "EPSG:28992"' });
  }
  if (source['size'] !== undefined && !isNumber(source['size'])) {
    warnings.push({ path: `${path}.size`, message: 'size should be a number of bytes' });
  }
  const auth = source['auth'];
  if (auth !== undefined) {
    if (!isObject(auth) || !isString(auth['scheme'])) {
      errors.push({ path: `${path}.auth`, message: 'auth requires scheme: what the source needs, never the secret itself' });
    } else if (!AUTH_SCHEMES.includes(auth['scheme'])) {
      warnings.push({ path: `${path}.auth.scheme`, message: `not an auth scheme this spec version defines (${AUTH_SCHEMES.join(', ')})` });
    }
  }
  const purpose = source['purpose'];
  if (purpose !== undefined && (!isString(purpose) || !PURPOSES.includes(purpose))) {
    warnings.push({ path: `${path}.purpose`, message: `purpose is a closed enum: ${PURPOSES.join(' | ')}` });
  }
  if (t === 'wms' && !(Array.isArray(source['layers']) && source['layers'].length > 0 && source['layers'].every(isString))) {
    errors.push({ path: `${path}.layers`, message: 'a wms source requires layers: a non-empty array of layer names' });
  }
  if (t === 'wmts' && !isString(source['layer'])) errors.push({ path: `${path}.layer`, message: 'a wmts source requires layer' });
  if ((t === 'pmtiles' || t === 'tilejson' || t === 'ogc-tiles') && source['data_type'] === undefined) {
    warnings.push({
      path: `${path}.data_type`,
      message: 'data_type is RECOMMENDED: without it a client cannot tell whether a style applies without fetching the source',
    });
  }
  if (t === 'xyz' && isNumber(source['min_tile_zoom']) && isNumber(source['max_tile_zoom']) && source['min_tile_zoom'] > source['max_tile_zoom']) {
    errors.push({ path: `${path}.max_tile_zoom`, message: 'max_tile_zoom must be >= min_tile_zoom (both inclusive)' });
  }
  if (t === 'xyz' && isString(href) && !/\{z\}/.test(href)) {
    warnings.push({ path: `${path}.href`, message: 'an xyz href is a {z}/{x}/{y} template; this one has no {z}' });
  }
  // Alternate deliveries: "Entries MUST NOT carry `alternates` of their own."
  const alternates = source['alternates'];
  if (alternates !== undefined) {
    if (!Array.isArray(alternates) || alternates.length === 0) {
      errors.push({ path: `${path}.alternates`, message: 'alternates must be a non-empty array of Source Objects' });
    } else {
      alternates.forEach((entry, i) => {
        const at = `${path}.alternates[${i}]`;
        if (isObject(entry) && entry['alternates'] !== undefined) {
          errors.push({ path: `${at}.alternates`, message: 'an alternate MUST NOT carry alternates of its own' });
        }
        validateSource(entry, at, errors, warnings);
        // "Every entry MUST deliver the same data as the containing source" —
        // only the parts a document can state are checkable.
        if (isObject(entry) && isObject(source)) {
          const canonicalVector = styleApplies(source as Source);
          const entryVector = styleApplies(entry as Source);
          if (canonicalVector !== entryVector) {
            warnings.push({
              path: at,
              message: `this alternate delivers ${entryVector ? 'vector' : 'raster'} data but the canonical source delivers ${canonicalVector ? 'vector' : 'raster'}; the Layer's style cannot apply to both`,
            });
          }
          const layers = source['source_layers'];
          const entryLayers = entry['source_layers'];
          if (Array.isArray(layers) && Array.isArray(entryLayers) && JSON.stringify([...layers].sort()) !== JSON.stringify([...entryLayers].sort())) {
            errors.push({ path: `${at}.source_layers`, message: 'an alternate must carry the same source-layer names as the canonical source' });
          }
        }
      });
    }
  }

  // The closed-set rule: warn, never reject. `local` is this client's own.
  const known = new Set(['type', 'href', 'local', 'alternates', 'size', 'crs', 'auth', 'purpose', ...(KNOWN_SOURCE_FIELDS[t] ?? [])]);
  for (const key of Object.keys(source)) {
    if (!known.has(key)) {
      warnings.push({ path: `${path}.${key}`, message: `not a field of a ${t} source in map_version 0.1.0 (kept: unknown fields are ignored, not rejected)` });
    }
  }
}

function validateLegend(legend: unknown, path: string, errors: Issue[], warnings: Issue[]): void {
  if (!isObject(legend)) {
    errors.push({ path, message: 'legend must be an object' });
    return;
  }
  const entries = legend['entries'];
  if (!Array.isArray(entries) || entries.length === 0) {
    errors.push({ path: `${path}.entries`, message: 'legend requires entries: at least one' });
    return;
  }
  entries.forEach((entry, i) => {
    const at = `${path}.entries[${i}]`;
    if (!isObject(entry) || !isString(entry['label'])) errors.push({ path: `${at}.label`, message: 'label is required' });
    if (isObject(entry) && entry['values'] !== undefined) {
      if (!Array.isArray(entry['values'])) {
        errors.push({ path: `${at}.values`, message: 'values must be an array: discrete values, or [min, max] pairs' });
      } else if (!isString(legend['field'])) {
        warnings.push({ path: `${at}.values`, message: 'give the legend a `field` whenever an entry has `values`; values with no field name values of nothing' });
      }
    }
    const symbol = isObject(entry) ? entry['symbol'] : undefined;
    if (!isObject(symbol) || !isString(symbol['type'])) {
      errors.push({ path: `${at}.symbol`, message: 'symbol is required and needs a type' });
      return;
    }
    const type = symbol['type'];
    const opacity = symbol['opacity'];
    if (opacity !== undefined && (!isNumber(opacity) || opacity < 0 || opacity > 1)) {
      errors.push({ path: `${at}.symbol.opacity`, message: 'symbol opacity must be a number from 0 to 1' });
    }
    if (type === 'fill' || type === 'line' || type === 'circle') {
      if (!isString(symbol['color'])) errors.push({ path: `${at}.symbol.color`, message: `a ${type} symbol requires color` });
    } else if (type === 'gradient') {
      const stops = symbol['stops'];
      if (!Array.isArray(stops) || stops.length < 2 || !stops.every((s) => isObject(s) && isString(s['color']))) {
        errors.push({ path: `${at}.symbol.stops`, message: 'a gradient symbol requires at least 2 stops, each with a color' });
      } else {
        const labelled = stops.filter((s) => (s as Record<string, unknown>)['value'] !== undefined).length;
        if (labelled !== 0 && labelled !== stops.length) errors.push({ path: `${at}.symbol.stops`, message: 'give `value` on all stops or none' });
      }
    } else if (type === 'image') {
      if (!isString(symbol['href'])) errors.push({ path: `${at}.symbol.href`, message: 'an image symbol requires href' });
    } else {
      errors.push({ path: `${at}.symbol.type`, message: `unknown symbol type ${JSON.stringify(type)}` });
    }
  });
}

function validateLayer(layer: unknown, path: string, isBasemap: boolean, errors: Issue[], warnings: Issue[]): void {
  if (!isObject(layer)) {
    errors.push({ path, message: 'layer must be an object' });
    return;
  }
  if (!isString(layer['id']) || layer['id'] === '') errors.push({ path: `${path}.id`, message: 'id is required and must be a non-empty string' });
  if (layer['source'] === undefined) errors.push({ path: `${path}.source`, message: 'source is required' });
  else validateSource(layer['source'], `${path}.source`, errors, warnings);

  if (layer['bbox'] !== undefined) checkBBox(layer['bbox'], `${path}.bbox`, errors);
  if (layer['opacity'] !== undefined && (!isNumber(layer['opacity']) || layer['opacity'] < 0 || layer['opacity'] > 1)) {
    errors.push({ path: `${path}.opacity`, message: 'opacity must be a number from 0 to 1' });
  }
  if (layer['visible'] !== undefined && typeof layer['visible'] !== 'boolean') errors.push({ path: `${path}.visible`, message: 'visible must be a boolean' });
  if (layer['minzoom'] !== undefined) checkZoom(layer['minzoom'], `${path}.minzoom`, errors);
  if (layer['maxzoom'] !== undefined) checkZoom(layer['maxzoom'], `${path}.maxzoom`, errors);
  if (isNumber(layer['minzoom']) && isNumber(layer['maxzoom']) && layer['maxzoom'] <= layer['minzoom']) {
    errors.push({ path: `${path}.maxzoom`, message: 'maxzoom MUST be > minzoom (a Layer maxzoom is exclusive)' });
  }
  if (layer['slot'] !== undefined && layer['slot'] !== 'below-labels' && layer['slot'] !== 'above-labels') {
    errors.push({ path: `${path}.slot`, message: "slot must be 'below-labels' or 'above-labels'" });
  }
  if (layer['style'] !== undefined) {
    const style = layer['style'];
    if (!isObject(style)) {
      errors.push({ path: `${path}.style`, message: 'style must be an object' });
    } else {
      const hasHref = isString(style['href']);
      const inline = style['layers'];
      const hasLayers = Array.isArray(inline) && inline.length > 0;
      if (!hasHref && !hasLayers) errors.push({ path: `${path}.style`, message: 'a style needs at least one of href and layers (layers non-empty)' });
      if (hasLayers) {
        (inline as unknown[]).forEach((sl, i) => {
          if (!isObject(sl) || !isString(sl['id'])) {
            errors.push({ path: `${path}.style.layers[${i}].id`, message: 'each inline style layer needs an id (the patch rule matches on it)' });
          } else if (sl['source'] !== undefined) {
            warnings.push({ path: `${path}.style.layers[${i}].source`, message: "merge rule 2: a style layer's source is ignored and replaced; stylesheets SHOULD omit source" });
          }
        });
      }
    }
    const src = layer['source'];
    // Only a type this version defines can be said to deliver imagery; an
    // unknown one is skipped, and its `style` is not an error.
    if (isObject(src) && isString(src['type']) && SOURCE_TYPES.includes(src['type'] as SourceType) && !styleApplies(src as Source)) {
      errors.push({ path: `${path}.style`, message: `style MUST NOT be given where the source delivers rendered imagery (source.type ${String(src['type'])})` });
    }
  }
  for (const field of ['popup', 'tooltip'] as const) {
    if (layer[field] === undefined) continue;
    const popup = layer[field];
    if (!isObject(popup) || !Array.isArray(popup['attributes']) || popup['attributes'].length === 0 || !popup['attributes'].every(isString)) {
      errors.push({ path: `${path}.${field}.attributes`, message: `${field} requires attributes: a non-empty array of property names` });
    } else if (popup['trigger'] !== undefined) {
      // Removed from the spec; read as a legacy alias, never rejected.
      warnings.push({
        path: `${path}.${field}.trigger`,
        message: 'popup.trigger was removed: popup shows on click, tooltip on hover. trigger: "hover" is read as a tooltip (legacy alias); publishers MUST NOT write it',
      });
    }
  }
  if (layer['highlight'] !== undefined && typeof layer['highlight'] !== 'boolean') {
    errors.push({ path: `${path}.highlight`, message: 'highlight must be a boolean' });
  }
  if (layer['legend'] !== undefined) validateLegend(layer['legend'], `${path}.legend`, errors, warnings);
  if (layer['provenance'] !== undefined) {
    const p = layer['provenance'];
    if (!isObject(p) || !isString(p['href'])) errors.push({ path: `${path}.provenance.href`, message: 'provenance requires href' });
  }
  if (isBasemap) {
    // `tooltip` is deliberately absent: it is honoured on the basemap.
    for (const ignored of ['slot', 'group', 'popup', 'minzoom', 'maxzoom', 'highlight']) {
      if (layer[ignored] !== undefined) warnings.push({ path: `${path}.${ignored}`, message: 'ignored on the basemap' });
    }
  }
}

/** Validate a parsed map document. */
export function validateMapDocument(doc: unknown): ValidationResult {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  if (!isObject(doc)) return { valid: false, errors: [{ path: '', message: 'a map document must be a JSON object' }], warnings };

  if (doc['type'] !== 'Map') errors.push({ path: 'type', message: 'type MUST be "Map"' });
  const version = doc['map_version'];
  if (!isString(version)) errors.push({ path: 'map_version', message: 'map_version is required' });
  else if (!/^\d+\.\d+\.\d+$/.test(version)) errors.push({ path: 'map_version', message: 'map_version must look like 0.1.0' });
  else if (!version.startsWith('0.1.')) {
    warnings.push({ path: 'map_version', message: `this client implements 0.1.x; fields new in ${version} will be ignored` });
  }
  if (!isString(doc['title']) || doc['title'] === '') errors.push({ path: 'title', message: 'title is required' });

  if (doc['thumbnail'] !== undefined) {
    const thumbnail = doc['thumbnail'];
    if (!isString(thumbnail) || thumbnail === '') {
      errors.push({ path: 'thumbnail', message: 'thumbnail must be a non-empty string: a URL, or a data:image/... URI' });
    } else if (thumbnail.startsWith('data:')) {
      if (!/^data:image\/[a-z0-9.+-]+[;,]/i.test(thumbnail)) {
        errors.push({ path: 'thumbnail', message: 'a data URI thumbnail must declare an image/... media type' });
      } else if (thumbnail.length > THUMBNAIL_WARN_BYTES) {
        warnings.push({
          path: 'thumbnail',
          message: `this data URI is ${Math.round(thumbnail.length / 1024)} kB; the spec says a data-URI thumbnail SHOULD be at most 8 kB`,
        });
      }
    }
  }

  if (doc['extensions'] !== undefined) {
    const extensions = doc['extensions'];
    if (!Array.isArray(extensions) || !extensions.every(isString)) {
      errors.push({ path: 'extensions', message: 'extensions must be an array of JSON Schema URIs' });
    }
  }

  if (doc['view'] !== undefined) {
    const view = doc['view'];
    if (!isObject(view)) {
      errors.push({ path: 'view', message: 'view must be an object' });
    } else {
      // "Either `bbox`, or `center` AND `zoom`." `center`/`zoom` are REQUIRED
      // only where `bbox` is absent — and `bbox` wins when both are present.
      const hasBbox = view['bbox'] !== undefined;
      if (hasBbox) checkBBox(view['bbox'], 'view.bbox', errors);
      const center = view['center'];
      if (center !== undefined || !hasBbox) {
        if (!Array.isArray(center) || center.length !== 2 || !center.every(isNumber)) {
          errors.push({ path: 'view.center', message: 'a view needs bbox, or center ([longitude, latitude] in WGS 84) and zoom' });
        } else if ((center[1] as number) < -90 || (center[1] as number) > 90) {
          errors.push({ path: 'view.center', message: 'latitude outside -90..90' });
        }
      }
      if (view['zoom'] !== undefined) checkZoom(view['zoom'], 'view.zoom', errors);
      else if (!hasBbox) errors.push({ path: 'view.zoom', message: 'a view needs bbox, or center and zoom' });
      if (view['pitch'] !== undefined && (!isNumber(view['pitch']) || view['pitch'] < 0 || view['pitch'] > 85)) {
        errors.push({ path: 'view.pitch', message: 'pitch must be 0..85' });
      }
    }
  }

  if (doc['extent'] !== undefined) {
    const extent = doc['extent'];
    if (!isObject(extent)) {
      errors.push({ path: 'extent', message: 'extent must be an object' });
    } else {
      if (extent['bbox'] !== undefined) checkBBox(extent['bbox'], 'extent.bbox', errors);
      const range = extent['zoom_range'];
      if (range !== undefined) {
        if (!Array.isArray(range) || range.length !== 2 || !range.every(isNumber)) {
          errors.push({ path: 'extent.zoom_range', message: 'zoom_range must be [min, max], two numbers, both inclusive' });
        } else {
          checkZoom(range[0], 'extent.zoom_range[0]', errors);
          checkZoom(range[1], 'extent.zoom_range[1]', errors);
          if ((range[1] as number) < (range[0] as number)) {
            errors.push({ path: 'extent.zoom_range', message: 'max MUST be >= min (both inclusive)' });
          }
        }
      }
      // The 0.1.0 spelling, read as a legacy alias; publishers MUST NOT write it.
      if (extent['minzoom'] !== undefined || extent['maxzoom'] !== undefined) {
        warnings.push({
          path: 'extent',
          message: 'extent.minzoom/maxzoom were renamed to zoom_range: [min, max] (both inclusive); read here as a legacy alias, but publishers MUST NOT write the old spelling',
        });
        if (extent['minzoom'] !== undefined) checkZoom(extent['minzoom'], 'extent.minzoom', errors);
        if (extent['maxzoom'] !== undefined) checkZoom(extent['maxzoom'], 'extent.maxzoom', errors);
        if (isNumber(extent['minzoom']) && isNumber(extent['maxzoom']) && extent['maxzoom'] < extent['minzoom']) {
          errors.push({ path: 'extent.maxzoom', message: 'extent.maxzoom MUST be >= extent.minzoom (both inclusive)' });
        }
      }
    }
  }

  if (doc['interaction'] !== undefined) {
    const interaction = doc['interaction'];
    if (!isObject(interaction)) {
      errors.push({ path: 'interaction', message: 'interaction must be an object of booleans' });
    } else {
      for (const field of INTERACTION_FIELDS) {
        if (interaction[field] !== undefined && typeof interaction[field] !== 'boolean') {
          errors.push({ path: `interaction.${field}`, message: 'must be a boolean (every default is true)' });
        }
      }
    }
  }

  if (doc['projection'] !== undefined) {
    const projection = doc['projection'];
    if (isObject(projection)) {
      if (!isString(projection['code']) || projection['code'] === '') {
        errors.push({ path: 'projection.code', message: 'the object form of projection requires code: an authority code string' });
      }
    } else if (!isString(projection)) {
      errors.push({ path: 'projection', message: 'projection must be an authority-code string or a Projection Object {code, def?, extent?}' });
    }
  }

  if (doc['style_spec'] !== undefined) {
    const spec = doc['style_spec'];
    if (!isObject(spec) || !isString(spec['dialect'])) {
      errors.push({ path: 'style_spec', message: 'style_spec requires dialect (absent style_spec means {"dialect": "maplibre"})' });
    }
  }

  if (doc['legend'] !== undefined) validateLegend(doc['legend'], 'legend', errors, warnings);

  const ids = new Map<string, string>();
  const claim = (layer: unknown, path: string): void => {
    if (!isObject(layer) || !isString(layer['id'])) return;
    const seen = ids.get(layer['id']);
    if (seen) {
      errors.push({
        path: `${path}.id`,
        message: `layer id ${JSON.stringify(layer['id'])} is already used at ${seen}; ids MUST be unique among all layers including the basemap`,
      });
    } else {
      ids.set(layer['id'], path);
    }
  };

  if (doc['basemap'] !== undefined) {
    validateLayer(doc['basemap'], 'basemap', true, errors, warnings);
    claim(doc['basemap'], 'basemap');
  }

  const groupIds = new Set<string>();
  if (doc['groups'] !== undefined) {
    if (!Array.isArray(doc['groups'])) {
      errors.push({ path: 'groups', message: 'groups must be an array' });
    } else {
      doc['groups'].forEach((group, i) => {
        const at = `groups[${i}]`;
        if (!isObject(group) || !isString(group['id']) || group['id'] === '') {
          errors.push({ path: `${at}.id`, message: 'id is required' });
          return;
        }
        if (groupIds.has(group['id'])) errors.push({ path: `${at}.id`, message: `duplicate group id ${JSON.stringify(group['id'])}` });
        groupIds.add(group['id']);
        if (group['parent'] !== undefined && !isString(group['parent'])) {
          errors.push({ path: `${at}.parent`, message: 'parent must be the id of another Group Object' });
        }
        const mode = group['visibility_mode'];
        if (mode !== undefined && mode !== 'independent' && mode !== 'exclusive') {
          errors.push({ path: `${at}.visibility_mode`, message: "visibility_mode must be 'independent' or 'exclusive'" });
        }
      });
      // "A cycle — a group reachable from itself through `parent` — makes the
      // document invalid; clients MUST NOT follow one, and a client that finds
      // one SHOULD treat the groups in it as top-level and report at map level
      // rather than hang." A reader is better served by the map than by a
      // refusal, so this is a warning and the plan flattens the cycle.
      for (const id of groupParentCycles(doc['groups'])) {
        warnings.push({
          path: 'groups',
          message: `group ${JSON.stringify(id)} is reachable from itself through parent; groups MUST NOT form a cycle, and this one is read as top-level`,
        });
      }
    }
  }

  if (doc['layers'] !== undefined) {
    if (!Array.isArray(doc['layers'])) {
      errors.push({ path: 'layers', message: 'layers must be an array' });
    } else {
      doc['layers'].forEach((layer, i) => {
        const at = `layers[${i}]`;
        validateLayer(layer, at, false, errors, warnings);
        claim(layer, at);
        if (isObject(layer) && isString(layer['group']) && !groupIds.has(layer['group'])) {
          warnings.push({ path: `${at}.group`, message: `no Group Object has id ${JSON.stringify(layer['group'])}; the layer is treated as ungrouped` });
        }
      });
    }
  }

  if (doc['links'] !== undefined) {
    if (!Array.isArray(doc['links'])) {
      errors.push({ path: 'links', message: 'links must be an array' });
    } else {
      doc['links'].forEach((link, i) => {
        if (!isObject(link) || !isString(link['href']) || !isString(link['rel'])) {
          errors.push({ path: `links[${i}]`, message: 'a link requires href and rel' });
          return;
        }
        if ((link['rel'] === 'derived_from' || link['rel'] === 'uses') && link['type'] === undefined) {
          warnings.push({ path: `links[${i}].type`, message: `publishers SHOULD set type on a ${link['rel']} link` });
        }
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function formatIssues(issues: Issue[]): string {
  return issues.map((e) => `  ${e.path || '(root)'}: ${e.message}`).join('\n');
}

/** Parse JSON text and validate it. Throws on malformed JSON or any hard error. */
export function parseMapDocument(text: string): { doc: MapDocument; warnings: Issue[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (cause) {
    throw new Error(`not JSON: ${(cause as Error).message}`);
  }
  const result = validateMapDocument(parsed);
  if (!result.valid) throw new Error(`not a valid map document:\n${formatIssues(result.errors)}`);
  // Legacy spellings are read here, once; nothing downstream writes them back.
  return { doc: normalizeMapDocument(parsed as MapDocument), warnings: result.warnings };
}

/** The overlay layers of a document; always an array. */
export function overlays(doc: MapDocument): Layer[] {
  return Array.isArray(doc.layers) ? doc.layers : [];
}
