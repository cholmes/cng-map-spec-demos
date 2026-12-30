import type Map from 'ol/Map.js';
import type BaseLayer from 'ol/layer/Base.js';
import type { GroupObject } from './types.js';

function layersInGroup(map: Map, groupId: string): BaseLayer[] {
  return map.getLayers().getArray().filter((l) => l.get('cng-group') === groupId);
}

/**
 * Enforce Group Object exclusive visibility at load time: "If more than
 * one member is visible when the map loads, clients MUST show only the
 * last in `layers` order." Relies on `map`'s layers already being in the
 * document's `layers` order (which `applyMapDocument` guarantees — group
 * membership never reorders layers relative to each other, only
 * interleaves basemap layers around them).
 */
export function applyGroupExclusivity(map: Map, groups: GroupObject[] | undefined): void {
  for (const group of groups ?? []) {
    if (group.visibility_mode !== 'exclusive') continue;
    const members = layersInGroup(map, group.id);
    const visible = members.filter((l) => l.getVisible());
    if (visible.length > 1) {
      for (const l of visible.slice(0, -1)) l.setVisible(false);
    }
  }
}

/**
 * Select exactly `layerId` as the visible member of exclusive group
 * `groupId`, hiding its other members — for wiring a layer-switcher radio
 * group. Pass `layerId: undefined` to turn the whole group off (a valid
 * state per spec: "An exclusive group MAY have no visible layer").
 */
export function setExclusiveLayer(map: Map, groupId: string, layerId: string | undefined): void {
  for (const layer of layersInGroup(map, groupId)) {
    layer.setVisible(layer.get('cng-id') === layerId);
  }
}
