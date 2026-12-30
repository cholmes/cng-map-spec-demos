import type Map from 'ol/Map.js';
import type { LegendObject, MapDocument } from './types.js';

export interface LegendPanel {
  layerId?: string; // undefined for the map-level legend
  layerTitle?: string;
  legend: LegendObject;
}

/**
 * Legend data for UI rendering: the map-level legend (if any) first, then
 * the legends of currently-visible layers, render order (bottom to top).
 * Legends are "authored content, not derived from styles" per spec, so
 * this only surfaces what the document explicitly provided — it does not
 * attempt to derive entries from a layer's resolved style.
 *
 * Call again after visibility changes (zoom, group switch, layer toggle)
 * to keep a legend panel in sync; this function is a pure read, not a
 * subscription.
 */
export function getLegendPanels(map: Map, doc: MapDocument): LegendPanel[] {
  const panels: LegendPanel[] = [];
  if (doc.legend) panels.push({ legend: doc.legend });

  for (const layer of map.getLayers().getArray()) {
    if (!layer.getVisible()) continue;
    const legend = layer.get('cng-legend') as LegendObject | undefined;
    if (legend) {
      panels.push({ layerId: layer.get('cng-id'), layerTitle: layer.get('cng-title'), legend });
    }
  }
  return panels;
}
