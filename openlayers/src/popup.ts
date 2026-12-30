import type Map from 'ol/Map.js';
import Overlay from 'ol/Overlay.js';
import type { FeatureLike } from 'ol/Feature.js';
import type { PopupObject } from './types.js';

export interface PopupController {
  overlay: Overlay;
  destroy(): void;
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

/**
 * Wire up click/hover interaction for every layer's `popup` field. Imagery
 * sources (raster tiles, WMS/WMTS, COG) never carry a `popup` — spec says
 * it is ignored there, which falls out naturally here since `layer.ts`
 * only sets `cng-popup` where the source is data and a `popup` was given.
 *
 * This is a minimal, dependency-free popup: callers that want their own
 * popup UI should ignore this and instead read `cng-popup`/`cng-legend`
 * off layers themselves (see `getLayerPopup` in `layer.ts`) and use
 * `map.forEachFeatureAtPixel` directly. `trigger: "hover"` here just means
 * `pointermove` — there is no separate touch fallback (the spec allows
 * clients without hover to treat it as `"click"`; this implementation
 * does not attempt to detect touch input).
 */
export function wirePopups(map: Map, container?: HTMLElement): PopupController {
  const element = container ?? document.createElement('div');
  element.classList.add('cng-popup');
  if (!container) {
    element.style.cssText = 'position:absolute;background:#fff;border:1px solid #888;border-radius:4px;padding:6px 8px;font:13px sans-serif;pointer-events:none;max-width:260px;box-shadow:0 1px 4px rgba(0,0,0,0.3);';
  }
  const overlay = new Overlay({ element, offset: [12, 0], positioning: 'bottom-left' });
  map.addOverlay(overlay);

  const handle = (pixel: number[], coordinate: number[], triggers: Array<'click' | 'hover'>) => {
    let shown = false;
    map.forEachFeatureAtPixel(
      pixel,
      (feature, layer) => {
        const popup = layer?.get('cng-popup') as PopupObject | undefined;
        if (!popup || !triggers.includes(popup.trigger ?? 'click')) return false;
        element.innerHTML = buildContent(feature, popup);
        overlay.setPosition(coordinate);
        shown = true;
        return true; // stop at the topmost matching feature
      },
      { hitTolerance: 2 },
    );
    if (!shown) overlay.setPosition(undefined);
  };

  const onClick = (evt: { pixel: number[]; coordinate: number[] }) => handle(evt.pixel, evt.coordinate, ['click']);
  const onMove = (evt: { pixel: number[]; coordinate: number[]; dragging: boolean }) => {
    if (evt.dragging) return;
    handle(evt.pixel, evt.coordinate, ['hover']);
  };

  map.on('singleclick', onClick as never);
  map.on('pointermove', onMove as never);

  return {
    overlay,
    destroy() {
      map.un('singleclick', onClick as never);
      map.un('pointermove', onMove as never);
      map.removeOverlay(overlay);
    },
  };
}
