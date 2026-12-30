/**
 * Default portrayal: "If no `style` is given for a data source, clients use a
 * default portrayal."
 *
 * We synthesise MapLibre style layers rather than deck.gl props directly, so
 * the default path goes through the same translator as an authored style. If
 * the translator is wrong, the default portrayal is wrong too — which is the
 * behaviour we want from a test harness for the spec.
 */

import type { MapLibreStyleLayer } from '../types.js';

/** A deliberately plain, readable palette. */
export const DEFAULT_PALETTE = {
  fill: '#3f7fb3',
  fillOpacity: 0.45,
  line: '#1f4e79',
  point: '#d9664e',
  pointStroke: '#ffffff'
};

export function defaultPortrayal(sourceLayer?: string): MapLibreStyleLayer[] {
  const sl = sourceLayer ? { 'source-layer': sourceLayer } : {};
  return [
    {
      id: 'default-fill',
      type: 'fill',
      ...sl,
      paint: {
        'fill-color': DEFAULT_PALETTE.fill,
        'fill-opacity': DEFAULT_PALETTE.fillOpacity
      }
    },
    {
      id: 'default-line',
      type: 'line',
      ...sl,
      paint: {
        'line-color': DEFAULT_PALETTE.line,
        'line-width': 1.2
      }
    },
    {
      id: 'default-circle',
      type: 'circle',
      ...sl,
      paint: {
        'circle-color': DEFAULT_PALETTE.point,
        'circle-radius': 4,
        'circle-stroke-color': DEFAULT_PALETTE.pointStroke,
        'circle-stroke-width': 1
      }
    }
  ];
}
