import { get as getProjection } from 'ol/proj.js';
import type { ProjectionObject } from './types.js';

/** The display projection used when the document's one cannot be resolved. */
export const FALLBACK_PROJECTION = 'EPSG:3857';

/**
 * Normalize the document's `projection` field — a string authority code
 * or a Projection Object `{code, def?, extent?}` (the string form is
 * shorthand for `code` alone) — to the authority code OL works with.
 *
 * Per spec, code `102100` (Esri's Web Mercator, with or without an
 * authority prefix) MUST be read as `EPSG:3857`.
 */
export function projectionCode(projection: string | ProjectionObject | undefined): string {
  const code = (typeof projection === 'object' && projection !== null ? projection.code : projection) ?? 'EPSG:3857';
  if (/^(?:[A-Za-z]+:)?102100$/.test(code)) return 'EPSG:3857';
  return code;
}

/**
 * True when OpenLayers can actually resolve the code — `ol/proj`'s
 * registry holds EPSG:3857/4326 and their aliases out of the box, and
 * anything else only once the embedder has registered it (e.g. via proj4
 * + `ol/proj/proj4`, which this library deliberately does not bundle).
 */
export function isProjectionRegistered(code: string): boolean {
  try {
    return getProjection(code) !== null && getProjection(code) !== undefined;
  } catch {
    return false;
  }
}

/**
 * The code to hand OpenLayers: `projectionCode`'s normalized value when
 * OL can resolve it, else `EPSG:3857`.
 *
 * Handing `new View({projection})` an unregistered code throws (`Cannot
 * read properties of null`) and takes the whole map with it, which no
 * reading of the spec allows: a client that cannot honour `projection`
 * reports `approximated` at map level naming it (see
 * `projectionWarnings`) and still draws the map.
 */
export function resolvedProjectionCode(projection: string | ProjectionObject | undefined): string {
  const code = projectionCode(projection);
  return isProjectionRegistered(code) ? code : FALLBACK_PROJECTION;
}

/**
 * Warnings for the parts of `projection` this library does not honour:
 * OL ships with only EPSG:3857/4326 (and their aliases) registered, and we
 * do not bundle proj4, so a `def` (PROJ/WKT2) cannot be registered here
 * and a bare unregistered code has nothing behind it either. Callers
 * surface these through the usual warnings channel; per spec a
 * display-only client reports `approximated` at map level naming the
 * projection.
 */
export function projectionWarnings(projection: string | ProjectionObject | undefined): string[] {
  if (projection === undefined) return [];
  const warnings: string[] = [];
  const code = projectionCode(projection);
  const def = typeof projection === 'object' && projection !== null ? projection.def : undefined;

  if (!isProjectionRegistered(code)) {
    warnings.push(
      `map: approximated — projection "${code}" is not registered with OpenLayers${def ? ' (its "def" cannot be registered by this library)' : ''}; the map is drawn in ${FALLBACK_PROJECTION} instead. Register the CRS (e.g. via proj4 + ol/proj/proj4) before applyMapDocument to honour it.`,
    );
    return warnings;
  }
  if (def) {
    warnings.push(
      `projection "${code}": "def" (custom CRS definition) is not registered by this library; the code resolved against OpenLayers' own registry instead, which may differ from the definition the document carries.`,
    );
  }
  return warnings;
}
