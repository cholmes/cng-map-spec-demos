import type { ProjectionObject } from './types.js';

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
 * Warnings for the parts of a Projection Object this library does not
 * honour: OL ships with only EPSG:3857/4326 (and their aliases)
 * registered, and we do not bundle proj4, so a `def` (PROJ/WKT2) cannot
 * be registered here. Callers surface these through the usual warnings
 * channel; per spec a display-only client reports `approximated` at map
 * level naming the projection.
 */
export function projectionWarnings(projection: string | ProjectionObject | undefined): string[] {
  if (typeof projection !== 'object' || projection === null) return [];
  const warnings: string[] = [];
  if (projection.def) {
    warnings.push(
      `projection "${projection.code}": "def" (custom CRS definition) is not registered by this library; the code is passed to OpenLayers as-is. Register the CRS (e.g. via proj4 + ol/proj/proj4) before applyMapDocument if the code is not built in.`,
    );
  }
  return warnings;
}
