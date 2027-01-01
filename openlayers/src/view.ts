import View from 'ol/View.js';
import type Map from 'ol/Map.js';
import type { Coordinate } from 'ol/coordinate.js';
import { fromLonLat, transformExtent } from 'ol/proj.js';
import { extend, createEmpty, isEmpty } from 'ol/extent.js';
import type { MapDocument, Bbox } from './types.js';
import { specExtentZoomToOlView } from './zoom.js';
import { resolvedProjectionCode } from './projection.js';

/** Options for how `applyView` moves the camera to a new document's view. */
export interface ApplyViewOptions {
  /**
   * Fly (zoom out, pan, zoom in) from the current camera to the new
   * document's view instead of jumping, started immediately so the new
   * layers load during the flight. Defaults to `true`, but the flight only
   * happens when it can mean anything: a document was already showing, the
   * projection is unchanged, the view actually moves, and the user has not
   * set `prefers-reduced-motion: reduce`. The first document on a fresh map
   * always jumps, so initial page load stays fast.
   */
  animate?: boolean;
}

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
 *
 * When a document was already showing (the map carries `cng-doc`) and
 * `options.animate` is not `false`, the camera flies to the new view —
 * OpenLayers' "flying to a location" recipe: one `view.animate` call pans
 * the center for the whole duration while a parallel chained call dips the
 * zoom out far enough that both endpoints would be on screen, then zooms
 * back in — instead of jumping, so the new layers load during the flight.
 * See `ApplyViewOptions` for when the flight is skipped.
 */
export function applyView(map: Map, doc: MapDocument, options?: ApplyViewOptions): string[] {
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

  if (doc.view?.pitch) {
    warnings.push(
      `map: approximated — "view.pitch" (${doc.view.pitch}°) is not applied: OpenLayers renders in 2D and has no camera tilt, so the opening view is drawn from directly overhead.`,
    );
  }

  const size = map.getSize();
  if (!centerZoom) {
    // `view.bbox` is fitted exactly like the defaulted extent; when there
    // is no `view` at all the spec's default applies (extent.bbox, else the
    // union of layer bboxes, else the world — for which OL's own initial
    // view is fine and the target stays undefined).
    const fitBbox = viewBbox ?? doc.extent?.bbox ?? unionOfLayerBboxes(doc);
    if (fitBbox) {
      if (size) {
        // Fitting the detached view resolves the target center/zoom before
        // the map sees it, so a flight can start from the old camera.
        view.fit(transformExtent(toXYXY(fitBbox), 'EPSG:4326', projection), { size, padding: [20, 20, 20, 20] });
      } else {
        // eslint-disable-next-line no-console
        console.warn('[cng-map-openlayers] applyView: map has no size yet; falling back to OL defaults instead of fitting the view/extent bbox. Call applyMapDocument after the map element has a size, or set a view explicitly.');
      }
    }
  }

  setViewWithFlight(map, view, options);
  return warnings;
}

/**
 * Put `view` (already holding the new document's target camera) on the
 * map: flying from the current camera when that is possible and wanted,
 * jumping otherwise.
 */
function setViewWithFlight(map: Map, view: View, options?: ApplyViewOptions): void {
  // `cng-doc` is set by applyMapDocument *after* applyView, so here it is
  // still the previous document: present means this is a switch, not the
  // first load (which stays an instant jump).
  const from =
    typeof map.getView === 'function' && typeof map.get === 'function' && map.get('cng-doc') && map.getView()
      ? cameraOf(map.getView())
      : undefined;
  const target = cameraOf(view);
  const fly =
    options?.animate !== false &&
    from !== undefined &&
    target !== undefined &&
    from.projection === target.projection &&
    !prefersReducedMotion() &&
    meaningfulMove(view, from, target);

  if (!fly) {
    map.setView(view);
    return;
  }
  // Start the new view at the old camera (the view's constraints may clamp
  // it, which is fine: the flight then starts from the clamped spot) and
  // fly to the target while the new layers load.
  view.setCenter(from.center);
  view.setZoom(from.zoom);
  view.setRotation(from.rotation);
  map.setView(view);
  flyTo(view, target, map.getSize());
}

interface Camera {
  center: Coordinate;
  zoom: number;
  rotation: number;
  projection: string;
}

function cameraOf(view: View): Camera | undefined {
  const center = view.getCenter();
  const zoom = view.getZoom();
  if (!center || zoom === undefined) return undefined;
  return { center, zoom, rotation: view.getRotation(), projection: view.getProjection().getCode() };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** A move worth animating: more than ~a quarter zoom level, a 20px-at-target pan, or a visible rotation. */
function meaningfulMove(view: View, from: Camera, target: Camera): boolean {
  const resolution = view.getResolutionForZoom(target.zoom);
  const distance = Math.hypot(target.center[0] - from.center[0], target.center[1] - from.center[1]);
  return (
    Math.abs(target.zoom - from.zoom) > 0.25 ||
    distance > resolution * 20 ||
    Math.abs(target.rotation - from.rotation) > 0.01
  );
}

/**
 * The plan for one flight, exported for tests: how far the zoom dips and
 * how long the whole move takes. `dipZoom` is the zoom at which both the
 * start and end centers would fit on a `viewportWidth`-pixel-wide screen
 * (never above either endpoint, never below `minZoom`); a move that needs
 * no dip (nearby target, or one endpoint already sees both) keeps
 * `dipZoom` at the lower endpoint.
 */
export function flyToPlan(
  view: View,
  from: { center: Coordinate; zoom: number },
  target: { center: Coordinate; zoom: number },
  viewportWidth: number,
): { dipZoom: number; duration: number } {
  const lower = Math.min(from.zoom, target.zoom);
  const distance = Math.hypot(target.center[0] - from.center[0], target.center[1] - from.center[1]);
  let dipZoom = lower;
  if (distance > 0) {
    // The zoom whose resolution shows both endpoints with some margin.
    const overview = view.getZoomForResolution(distance / (viewportWidth * 0.7));
    if (overview !== undefined && overview < lower) dipZoom = Math.max(overview, view.getMinZoom());
  }
  // Longer flights for bigger zoom excursions, within sane bounds.
  const excursion = (from.zoom - dipZoom) + (target.zoom - dipZoom);
  const duration = Math.round(Math.min(2500, Math.max(800, 600 + excursion * 150)));
  return { dipZoom, duration };
}

/** OpenLayers' "flying to a location" recipe: pan for the whole duration, zoom out then in alongside. */
function flyTo(view: View, target: Camera, size: number[] | undefined): void {
  const from = cameraOf(view);
  if (!from) return;
  const { dipZoom, duration } = flyToPlan(view, from, target, size?.[0] ?? 1024);
  view.animate({ center: target.center, rotation: target.rotation, duration });
  if (dipZoom < Math.min(from.zoom, target.zoom) - 0.05) {
    view.animate({ zoom: dipZoom, duration: duration / 2 }, { zoom: target.zoom, duration: duration / 2 });
  } else {
    view.animate({ zoom: target.zoom, duration });
  }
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
