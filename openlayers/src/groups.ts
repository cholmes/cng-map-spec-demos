import type OlMap from 'ol/Map.js';
import type BaseLayer from 'ol/layer/Base.js';
import type { GroupObject, StatusEntry } from './types.js';

function layersInGroup(map: OlMap, groupId: string): BaseLayer[] {
  return map.getLayers().getArray().filter((l) => l.get('cng-group') === groupId);
}

/**
 * Enforce Group Object exclusive visibility at load time: "If more than
 * one member is visible when the map loads, clients MUST show only the
 * last in `layers` order." Relies on `map`'s layers already being in the
 * document's `layers` order (which `applyMapDocument` guarantees — group
 * membership never reorders layers relative to each other, only
 * interleaves basemap layers around them).
 *
 * Returns a `hidden-by-group` status for each layer it turned off, naming
 * the member that took the slot — the spec keeps `hidden` and
 * `hidden-by-group` apart "because readers ask different questions about
 * them ('I turned that off' versus 'why did that one go away')".
 */
export function applyGroupExclusivity(map: OlMap, groups: GroupObject[] | undefined): StatusEntry[] {
  const statuses: StatusEntry[] = [];
  for (const group of groups ?? []) {
    if (group.visibility_mode !== 'exclusive') continue;
    const members = layersInGroup(map, group.id);
    const visible = members.filter((l) => l.getVisible());
    if (visible.length > 1) {
      const winner = visible[visible.length - 1];
      for (const l of visible.slice(0, -1)) {
        l.setVisible(false);
        statuses.push({
          layerId: l.get('cng-id'),
          status: 'hidden-by-group',
          reason: `exclusive group "${group.id}" gave the slot to "${winner.get('cng-id')}", the last visible member in layers order.`,
        });
      }
    }
  }
  return statuses;
}

/** One node of the `groups` tree: a Group Object plus its children. */
export interface GroupNode {
  group: GroupObject;
  children: GroupNode[];
}

/**
 * Read the `groups` array's `parent` pointers as a tree, for a layer
 * switcher. "`groups` stays a flat array; the tree is the `parent`
 * pointers read over it. Depth is unbounded."
 *
 * Two document errors are handled rather than followed: "A value matching
 * no Group Object is ignored (the group is top-level)", and a cycle — "a
 * group reachable from itself through `parent`" — "makes the document
 * **invalid**; clients MUST NOT follow one, and a client that finds one
 * SHOULD treat the groups in it as top-level and report at map level
 * rather than hang." A visited set over each group's ancestor chain is
 * what makes "rather than hang" true at unbounded depth.
 *
 * Returns the top-level nodes and one map-level warning naming every
 * group found in a cycle (one warning, not one per group).
 */
export function buildGroupTree(groups: GroupObject[] | undefined): { roots: GroupNode[]; warnings: string[] } {
  const list = groups ?? [];
  const byId = new Map(list.map((g) => [g.id, g]));
  const inCycle = new Set<string>();

  for (const group of list) {
    const seen = new Set<string>([group.id]);
    for (let current = group.parent; current !== undefined; current = byId.get(current)?.parent) {
      if (seen.has(current)) {
        // `current` is the entry point of the cycle: walk the loop itself
        // so a group that merely *points into* one is not named as part
        // of it (it is still treated as top-level below, since it cannot
        // be nested under a group this client refuses to follow).
        for (let id: string | undefined = current; id !== undefined && !inCycle.has(id); id = byId.get(id)?.parent) {
          inCycle.add(id);
        }
        break;
      }
      seen.add(current);
    }
  }

  const nodes = new Map(list.map((g) => [g.id, { group: g, children: [] } as GroupNode]));
  const roots: GroupNode[] = [];
  for (const group of list) {
    const node = nodes.get(group.id)!;
    const parent = group.parent !== undefined && !inCycle.has(group.id) ? nodes.get(group.parent) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node); // no parent, a parent matching no group, or a cycle
  }

  const warnings = inCycle.size
    ? [
        `map: approximated — groups [${[...inCycle].map((id) => `"${id}"`).join(', ')}] are reachable from themselves through "parent", which makes the document invalid; the cycle is not followed and those groups are shown at the top level.`,
      ]
    : [];
  return { roots, warnings };
}

/**
 * Select exactly `layerId` as the visible member of exclusive group
 * `groupId`, hiding its other members — for wiring a layer-switcher radio
 * group. Pass `layerId: undefined` to turn the whole group off (a valid
 * state per spec: "An exclusive group MAY have no visible layer").
 */
export function setExclusiveLayer(map: OlMap, groupId: string, layerId: string | undefined): void {
  for (const layer of layersInGroup(map, groupId)) {
    layer.setVisible(layer.get('cng-id') === layerId);
  }
}
