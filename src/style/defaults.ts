/**
 * The default portrayal, for a data source with no `style`.
 *
 * `examples/default-portrayal.style.json` in cng-map-spec is **the** normative
 * document: "Clients rendering a feature source (`geojson`, `flatgeobuf`,
 * `geoparquet`) with no `style` MUST draw it as that document describes, up to
 * their own translation loss." These four layers are transcribed from it
 * literally — same ids, same geometry-type filters, same colours, widths and
 * joins. They are not this implementation's taste, and changing them is a
 * conformance break, not a restyle.
 *
 * We synthesise MapLibre style layers rather than deck.gl props directly, so
 * the default path goes through the same translator as an authored style. If
 * the translator is wrong, the default portrayal is wrong too — which is the
 * behaviour we want from a test harness for the spec.
 */

import type { Diagnostic, MapLibreStyleLayer } from '../types.js';

/** The normative palette, from the spec's default-portrayal document. */
export const DEFAULT_PALETTE = {
  fill: '#4a6f8a',
  fillOpacity: 0.35,
  /** Polygon outline and line colour; the document uses one dark tone for both. */
  line: '#2c4557',
  point: '#4a6f8a',
  pointStroke: '#ffffff'
};

export function defaultPortrayal(sourceLayer?: string): MapLibreStyleLayer[] {
  const sl = sourceLayer ? { 'source-layer': sourceLayer } : {};
  return [
    {
      id: 'default-fill',
      type: 'fill',
      ...sl,
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: {
        'fill-color': DEFAULT_PALETTE.fill,
        'fill-opacity': DEFAULT_PALETTE.fillOpacity
      }
    },
    {
      id: 'default-fill-outline',
      type: 'line',
      ...sl,
      filter: ['==', ['geometry-type'], 'Polygon'],
      layout: {
        'line-join': 'round'
      },
      paint: {
        'line-color': DEFAULT_PALETTE.line,
        'line-width': 1
      }
    },
    {
      id: 'default-line',
      type: 'line',
      ...sl,
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: {
        'line-cap': 'round',
        'line-join': 'round'
      },
      paint: {
        'line-color': DEFAULT_PALETTE.line,
        'line-width': 1.5
      }
    },
    {
      id: 'default-circle',
      type: 'circle',
      ...sl,
      filter: ['==', ['geometry-type'], 'Point'],
      paint: {
        'circle-color': DEFAULT_PALETTE.point,
        'circle-radius': 4,
        'circle-stroke-color': DEFAULT_PALETTE.pointStroke,
        'circle-stroke-width': 1
      }
    }
  ];
}

/**
 * The default portrayal for a data source with no `style`.
 *
 * A feature source gets the normative document as written. A *tiled* vector
 * source is the case the spec singles out: "For a tiled vector source with no
 * `style` and no `source_layers` there is nothing to default to: the document
 * never names the layers inside the archive, so a client cannot write even a
 * geometry-keyed style. Reporting the layer `skipped` with that as the reason
 * is conforming, and is what a client SHOULD do rather than range-read an
 * archive to invent a portrayal. With `source_layers` given, apply the default
 * portrayal to each named layer."
 *
 * So: one copy of the portrayal per named source layer (ids suffixed to stay
 * unique), and nothing at all — reported — when the archive's layers are
 * unnamed. Drawing the whole archive from `source_layers[0]`, or from no
 * source-layer binding at all, is the thing this replaces: it either hides
 * every layer but the first or draws all of them in one colour.
 */
export function defaultPortrayalFor(
  delivery: { type: string; source_layers?: string[] },
  tiled: boolean,
  scope: string,
  diagnostics: Diagnostic[]
): MapLibreStyleLayer[] {
  if (!tiled) return defaultPortrayal();
  const named = delivery.source_layers ?? [];
  if (named.length === 0) {
    diagnostics.push({
      scope,
      kind: 'skipped',
      construct: 'default portrayal',
      message:
        `the layer has no \`style\` and its \`${delivery.type}\` delivery names no ` +
        '`source_layers`, so there is nothing to default to: the document never names the ' +
        'layers inside the archive, and a geometry-keyed default cannot be bound to them. ' +
        'Nothing is drawn. Give the layer a `style`, or the source a `source_layers`.'
    });
    return [];
  }
  return named.flatMap((sourceLayer) =>
    defaultPortrayal(sourceLayer).map((sl) => ({ ...sl, id: `${sl.id}:${sourceLayer}` }))
  );
}
