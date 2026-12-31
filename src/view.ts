import View from 'ol/View.js';
import type Map from 'ol/Map.js';
import { fromLonLat, transformExtent } from 'ol/proj.js';
import { extend, createEmpty, isEmpty } from 'ol/extent.js';
import type { MapDocument, Bbox } from './types.js';
import { specExtentZoomToOlView } from './zoom.js';
import { resolvedProjectionCode } from './projection.js';

/**
 * Build and apply the `ol/View` for a map document: `view` (or its spec
 * default: fit `extent.bbox`, else the union of layer `bbox` values, else
 * the world) plus `extent` as navigation constraints.
 *
 * A View Object is "either `bbox`, or `center` **and** `zoom`", and
 * **`bbox` wins when both are present** — so a `bbox` view goes through
 * the same `transformExtent` + `view.fit` path as the defaulted extent,
 * and `center`/`zoom` are read only when there is no `bbox`. `bearing`
 * applies to either form.
 *
 * Spec zoom numbers are passed straight to OL's `zoom`/`minZoom`/`maxZoom`
 * with **no conversion** — see `zoom.ts` for why OL's default view already
 * uses the WebMercatorQuad convention the spec's zoom fields are defined
 * against. `extent.bbox` becomes OL's `extent` view constraint
 * (`constrainOnlyCenter: false`, so panning is blocked at the box itself,
 * matching "clients SHOULD prevent panning beyond it").
 *
 * Returns map-level warnings (an unhonoured `view.pitch`: OpenLayers is a
 * 2D renderer and has no camera tilt, so the field is reported
 * `approximated` once rather than failing the document).
 */
export function applyView(map: Map, doc: MapDocument): string[] {
  const warnings: string[] = [];
  const projection = resolvedProjectionCode(doc.projection);
  const { minZoom, maxZoom } = specExtentZoomToOlView(doc.extent);

  let extentConstraint: [number, number, number, number] | undefined;
  if (doc.extent?.bbox) {
    extentConstraint = transformExtent(toXYXY(doc.extent.bbox), 'EPSG:4326', projection) as [number, number, number, number];
  }

  const viewBbox = doc.view?.bbox;
  // `center` + `zoom` are only read when there is no `bbox`, and only when
  // both are present (either alone is not a valid View Object).
  const centerZoom =
    !viewBbox && doc.view?.center !== undefined && doc.view?.zoom !== undefined
      ? { center: doc.view.center, zoom: doc.view.zoom }
      : undefined;

  const view = new View({
    projection,
    minZoom,
    maxZoom,
    extent: extentConstraint,
    constrainOnlyCenter: false,
    center: centerZoom ? fromLonLat(centerZoom.center, projection) : undefined,
    zoom: centerZoom?.zoom,
    rotation: doc.view?.bearing !== undefined ? (-doc.view.bearing * Math.PI) / 180 : undefined,
  });
  map.setView(view);

  if (doc.view?.pitch) {
    warnings.push(
      `map: approximated — "view.pitch" (${doc.view.pitch}°) is not applied: OpenLayers renders in 2D and has no camera tilt, so the opening view is drawn from directly overhead.`,
    );
  }

  if (centerZoom) return warnings; // explicit center/zoom given, nothing to fit

  // `view.bbox` is fitted exactly like the defaulted extent; when there is
  // no `view` at all the spec's default applies (extent.bbox, else the
  // union of layer bboxes, else the world).
  const fitBbox = viewBbox ?? doc.extent?.bbox ?? unionOfLayerBboxes(doc);
  if (!fitBbox) return warnings; // world default: OL's own initial view is fine

  const size = map.getSize();
  if (!size) {
    // eslint-disable-next-line no-console
    console.warn('[cng-map-openlayers] applyView: map has no size yet; falling back to OL defaults instead of fitting the view/extent bbox. Call applyMapDocument after the map element has a size, or set a view explicitly.');
    return warnings;
  }
  const extent = transformExtent(toXYXY(fitBbox), 'EPSG:4326', projection);
  view.fit(extent, { size, padding: [20, 20, 20, 20] });
  return warnings;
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
