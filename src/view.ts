import View from 'ol/View.js';
import type Map from 'ol/Map.js';
import { fromLonLat, transformExtent } from 'ol/proj.js';
import { extend, createEmpty, isEmpty } from 'ol/extent.js';
import type { MapDocument, Bbox } from './types.js';
import { specExtentZoomToOlView } from './zoom.js';
import { projectionCode } from './projection.js';

/**
 * Build and apply the `ol/View` for a map document: `view` (or its spec
 * default: fit `extent.bbox`, else the union of layer `bbox` values, else
 * the world) plus `extent` as navigation constraints.
 *
 * Spec zoom numbers are passed straight to OL's `zoom`/`minZoom`/`maxZoom`
 * with **no conversion** — see `zoom.ts` for why OL's default view already
 * uses the WebMercatorQuad convention the spec's zoom fields are defined
 * against. `extent.bbox` becomes OL's `extent` view constraint
 * (`constrainOnlyCenter: false`, so panning is blocked at the box itself,
 * matching "clients SHOULD prevent panning beyond it").
 */
export function applyView(map: Map, doc: MapDocument): void {
  const projection = projectionCode(doc.projection);
  const { minZoom, maxZoom } = specExtentZoomToOlView(doc.extent);

  let extentConstraint: [number, number, number, number] | undefined;
  if (doc.extent?.bbox) {
    extentConstraint = transformExtent(toXYXY(doc.extent.bbox), 'EPSG:4326', projection) as [number, number, number, number];
  }

  const view = new View({
    projection,
    minZoom,
    maxZoom,
    extent: extentConstraint,
    constrainOnlyCenter: false,
    center: doc.view ? fromLonLat(doc.view.center, projection) : undefined,
    zoom: doc.view?.zoom,
    rotation: doc.view?.bearing !== undefined ? (-doc.view.bearing * Math.PI) / 180 : undefined,
  });
  map.setView(view);

  if (doc.view) return; // explicit view given, nothing to default

  const fitBbox = doc.extent?.bbox ?? unionOfLayerBboxes(doc);
  if (!fitBbox) return; // world default: OL's own initial view is fine

  const size = map.getSize();
  if (!size) {
    // eslint-disable-next-line no-console
    console.warn('[cng-map-openlayers] applyView: map has no size yet; falling back to OL defaults instead of fitting the default extent. Call applyMapDocument after the map element has a size, or set a view explicitly.');
    return;
  }
  const extent = transformExtent(toXYXY(fitBbox), 'EPSG:4326', projection);
  view.fit(extent, { size, padding: [20, 20, 20, 20] });
}

function toXYXY(bbox: Bbox): [number, number, number, number] {
  return bbox.length === 6 ? [bbox[0], bbox[1], bbox[3], bbox[4]] : bbox;
}

function unionOfLayerBboxes(doc: MapDocument): Bbox | undefined {
  const extent = createEmpty();
  for (const layer of doc.layers ?? []) {
    if (layer.bbox) extend(extent, toXYXY(layer.bbox));
  }
  return isEmpty(extent) ? undefined : (extent as Bbox);
}
