import type Map from 'ol/Map.js';
import Overlay from 'ol/Overlay.js';
import Feature, { type FeatureLike } from 'ol/Feature.js';
import RenderFeature, { toFeature } from 'ol/render/Feature.js';
import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import Style from 'ol/style/Style.js';
import Stroke from 'ol/style/Stroke.js';
import Fill from 'ol/style/Fill.js';
import CircleStyle from 'ol/style/Circle.js';
import type { LayerObject, PopupObject } from './types.js';

export interface PopupController {
  overlay: Overlay;
  /** The hover tooltip's own overlay (independent of the click popup's). */
  tooltipOverlay: Overlay;
  /** The unmanaged layer the hovered feature is drawn into for `highlight`. */
  highlightLayer: VectorLayer;
  destroy(): void;
}

/**
 * Normalize a Layer Object's interaction fields to the current spec's
 * shape: `popup` shows on click, `tooltip` shows on hover, and the
 * removed `popup.trigger` is read as a legacy alias per the spec's
 * license — `trigger: "hover"` reads as a tooltip (unless the layer
 * already has an explicit `tooltip`, which wins; the legacy popup is
 * then dropped rather than doubled). `trigger` is stripped from the
 * result in every case; it must never be written back out.
 */
export function normalizePopupFields(layer: Pick<LayerObject, 'popup' | 'tooltip'>): {
  popup?: PopupObject;
  tooltip?: PopupObject;
} {
  const strip = (p: PopupObject): PopupObject => {
    const { trigger: _trigger, ...rest } = p;
    return rest as PopupObject;
  };
  let popup = layer.popup;
  let tooltip = layer.tooltip;
  if (popup?.trigger === 'hover') {
    if (!tooltip) tooltip = popup;
    popup = undefined;
  }
  return {
    popup: popup ? strip(popup) : undefined,
    tooltip: tooltip ? strip(tooltip) : undefined,
  };
}

function buildContent(feature: FeatureLike, popup: PopupObject): string {
  const rows = popup.attributes
    .map((attr) => `<tr><th>${escapeHtml(attr)}</th><td>${escapeHtml(String(feature.get(attr) ?? ''))}</td></tr>`)
    .join('');
  return `<table class="cng-popup-table">${rows}</table>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const HIGHLIGHT_STYLE = new Style({
  stroke: new Stroke({ color: '#00bcd4', width: 3 }),
  fill: new Fill({ color: 'rgba(0, 188, 212, 0.15)' }),
  image: new CircleStyle({
    radius: 8,
    stroke: new Stroke({ color: '#00bcd4', width: 3 }),
    fill: new Fill({ color: 'rgba(0, 188, 212, 0.15)' }),
  }),
});

function makePopupElement(container: HTMLElement | undefined, className: string): HTMLElement {
  const element = container ?? document.createElement('div');
  element.classList.add(className);
  if (!container) {
    element.style.cssText =
      'position:absolute;background:#fff;border:1px solid #888;border-radius:4px;padding:6px 8px;font:13px sans-serif;pointer-events:none;max-width:260px;box-shadow:0 1px 4px rgba(0,0,0,0.3);';
  }
  return element;
}

/**
 * Wire up interaction for every layer's `popup` (click), `tooltip`
 * (hover, same Popup Object shape) and `highlight` (hover indication)
 * fields. Imagery sources never carry these — the spec says they are
 * ignored there, which falls out naturally here since `layer.ts` only
 * sets `cng-popup`/`cng-tooltip`/`cng-highlight` where the source
 * delivers data.
 *
 * `tooltip` rides OL `pointermove`, so touch-only input never sees it —
 * exactly the spec's "touch-only clients ignore it"; the click popup
 * still works from a tap. The removed `popup.trigger` is honoured as a
 * legacy read alias upstream in `normalizePopupFields`.
 *
 * `highlight` draws the hovered feature into an unmanaged overlay layer.
 * Real vector features (GeoJSON/GeoParquet/FlatGeobuf) are used as-is;
 * vector-tile features (RenderFeatures) are converted with `toFeature()`,
 * so the highlight is per-tile geometry — a feature crossing tile
 * boundaries highlights one tile's piece, which is the indication OL's
 * rendering path offers. Deliveries with no feature at the pixel at all
 * (rendered imagery) are reported `approximated` at build time in
 * `layer.ts`, not here.
 *
 * This is a minimal, dependency-free wiring: callers that want their own
 * popup UI should ignore this and instead read `cng-popup`/`cng-tooltip`
 * off layers themselves (see `getLayerPopup` in `layer.ts`) and use
 * `map.forEachFeatureAtPixel` directly.
 */
export function wirePopups(map: Map, container?: HTMLElement): PopupController {
  const popupElement = makePopupElement(container, 'cng-popup');
  const overlay = new Overlay({ element: popupElement, offset: [12, 0], positioning: 'bottom-left' });
  map.addOverlay(overlay);

  const tooltipElement = makePopupElement(undefined, 'cng-tooltip');
  const tooltipOverlay = new Overlay({ element: tooltipElement, offset: [12, -8], positioning: 'bottom-left' });
  map.addOverlay(tooltipOverlay);

  const highlightSource = new VectorSource();
  const highlightLayer = new VectorLayer({ source: highlightSource, style: HIGHLIGHT_STYLE, zIndex: 10000 });
  highlightLayer.setMap(map); // unmanaged: never part of the document's layer list

  const handle = (
    pixel: number[],
    coordinate: number[],
    field: 'cng-popup' | 'cng-tooltip',
    element: HTMLElement,
    targetOverlay: Overlay,
  ) => {
    let shown = false;
    map.forEachFeatureAtPixel(
      pixel,
      (feature, layer) => {
        const popup = layer?.get(field) as PopupObject | undefined;
        if (!popup) return false;
        element.innerHTML = buildContent(feature, popup);
        targetOverlay.setPosition(coordinate);
        shown = true;
        return true; // stop at the topmost matching feature
      },
      { hitTolerance: 2 },
    );
    if (!shown) targetOverlay.setPosition(undefined);
  };

  const handleHighlight = (pixel: number[]) => {
    let hovered: Feature | undefined;
    map.forEachFeatureAtPixel(
      pixel,
      (feature, layer) => {
        if (!layer?.get('cng-highlight')) return false;
        if (feature instanceof Feature) hovered = feature;
        else if (feature instanceof RenderFeature) hovered = toFeature(feature);
        return hovered !== undefined;
      },
      { hitTolerance: 2 },
    );
    const current = highlightSource.getFeatures();
    if (current.length === 1 && current[0] === hovered) return;
    highlightSource.clear(true);
    if (hovered) highlightSource.addFeature(hovered);
  };

  const onClick = (evt: { pixel: number[]; coordinate: number[] }) =>
    handle(evt.pixel, evt.coordinate, 'cng-popup', popupElement, overlay);
  const onMove = (evt: { pixel: number[]; coordinate: number[]; dragging: boolean }) => {
    if (evt.dragging) return;
    handle(evt.pixel, evt.coordinate, 'cng-tooltip', tooltipElement, tooltipOverlay);
    handleHighlight(evt.pixel);
  };

  map.on('singleclick', onClick as never);
  map.on('pointermove', onMove as never);

  return {
    overlay,
    tooltipOverlay,
    highlightLayer,
    destroy() {
      map.un('singleclick', onClick as never);
      map.un('pointermove', onMove as never);
      map.removeOverlay(overlay);
      map.removeOverlay(tooltipOverlay);
      highlightLayer.setMap(null);
    },
  };
}
