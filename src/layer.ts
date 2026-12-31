import type Map from 'ol/Map.js';
import type BaseLayer from 'ol/layer/Base.js';
import type { LayerObject, Source } from './types.js';
import { buildSourceLayerWithAlternates, statusOfError } from './sources/index.js';
import { applyLayerStyle } from './style.js';
import { resolveHref } from './resolve.js';
import { specMinZoomToOl, specMaxZoomToOl } from './zoom.js';
import { normalizePopupFields } from './popup.js';

export interface BuiltLayer {
  layer: BaseLayer;
  warnings: string[];
}

/**
 * Build one overlay Layer Object into a single OL layer, with Layer-level
 * presentation fields applied:
 *
 * - `opacity` -> `layer.setOpacity()`. OL layers carry a single native
 *   alpha applied to the whole rendered output, so this is a straight,
 *   *exact* application — unlike a MapLibre client, which has to multiply
 *   every expanded style layer's own `*-opacity` paint property (and can
 *   only approximate when that property is itself an expression per the
 *   spec's own carve-out). This is a case where OL's layer model is a
 *   strictly better fit for this one field than the spec's primary
 *   reference renderer.
 * - `visible` -> `layer.setVisible()`.
 * - `minzoom`/`maxzoom` -> `layer.setMinZoom()`/`setMaxZoom()`, translated
 *   for OL's exclusive-min/inclusive-max convention (see `zoom.ts`).
 *
 * `slot`, `group`, `popup` and `legend` are recorded as plain OL layer
 * properties (`cng-*`) for `applyMapDocument` (slot/group) and for
 * consumers (popup wiring, legend UI) to read back via `layer.get(...)`;
 * they aren't OL concepts with a built-in home.
 */
export async function buildOverlayLayer(
  layerObject: LayerObject,
  baseUrl: string | undefined,
  projection: string,
): Promise<BuiltLayer> {
  const warnings: string[] = [];

  const resolveSourceHref = (s: Source): Source => ({ ...s, href: resolveHref(s.href, baseUrl) }) as Source;

  let built;
  try {
    built = await buildSourceLayerWithAlternates(layerObject.source, { baseUrl, projection }, resolveSourceHref);
  } catch (err) {
    throw Object.assign(new Error(`layer "${layerObject.id}": ${(err as Error).message}`), {
      layerId: layerObject.id,
      cngStatus: statusOfError(err),
    });
  }
  warnings.push(...built.warnings);

  if (built.isData) {
    const styleWarnings = await applyLayerStyle(built.layer, layerObject, baseUrl, built.sourceLayers);
    warnings.push(...styleWarnings);
  } else if (layerObject.style) {
    warnings.push(`layer "${layerObject.id}": "style" is given but the source delivers imagery; per spec this field MUST NOT be set here, so it is ignored.`);
  }

  const opacity = layerObject.opacity ?? 1;
  built.layer.setOpacity(opacity);
  built.layer.setVisible(layerObject.visible ?? true);
  const olMinZoom = specMinZoomToOl(layerObject.minzoom);
  const olMaxZoom = specMaxZoomToOl(layerObject.maxzoom);
  if (olMinZoom !== undefined) built.layer.setMinZoom(olMinZoom);
  if (olMaxZoom !== undefined) built.layer.setMaxZoom(olMaxZoom);

  built.layer.set('cng-id', layerObject.id);
  built.layer.set('cng-title', layerObject.title ?? layerObject.id);
  built.layer.set('cng-attribution', layerObject.attribution);
  built.layer.set('cng-slot', layerObject.slot ?? 'below-labels');
  built.layer.set('cng-group', layerObject.group);
  built.layer.set('cng-legend', layerObject.legend);

  // `popup`/`tooltip`/`highlight` apply only where the source delivers
  // data (the spec ignores them on imagery); `normalizePopupFields` also
  // honours the removed `popup.trigger` as a legacy read alias.
  if (built.isData) {
    const { popup, tooltip } = normalizePopupFields(layerObject);
    built.layer.set('cng-popup', popup);
    built.layer.set('cng-tooltip', tooltip);
    if (layerObject.highlight) built.layer.set('cng-highlight', true);
  } else if (layerObject.highlight) {
    // The rendering path delivers imagery: there is no feature at the
    // pixel to indicate. Per spec, a client that cannot indicate the
    // feature MUST report the layer `approximated`.
    warnings.push(
      `layer "${layerObject.id}": approximated — "highlight" is set but this delivery renders imagery, so the hovered feature cannot be indicated.`,
    );
  }

  const maplibrePaintOverrides = layerObject['maplibre:paint-overrides'];
  if (maplibrePaintOverrides) {
    warnings.push(`layer "${layerObject.id}": "maplibre:paint-overrides" (MapLibre vendor extension) has no OL equivalent and is ignored.`);
  }

  return { layer: built.layer, warnings };
}

/** Attach the `cng-popup` click/hover handling for one map, across all its layers. See popup.ts. */
export function getLayerPopup(layer: BaseLayer): LayerObject['popup'] | undefined {
  return layer.get('cng-popup');
}

export function findLayerById(map: Map, id: string): BaseLayer | undefined {
  return map.getAllLayers().find((l) => l.get('cng-id') === id);
}
