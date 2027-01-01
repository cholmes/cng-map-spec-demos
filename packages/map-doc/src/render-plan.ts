// The spec's "Rendering a map document" algorithm, as data.
//
// A render plan is what step 2–5 of the algorithm decide *before* anything
// touches a map: the order layers are inserted in, which slot each goes to,
// which are initially visible once exclusive groups are enforced, the camera,
// the navigation limits, and the switcher order. Keeping it as a value is what
// makes the ordering rules testable without a browser.

import { styleApplies } from './validate.ts';
import { effectiveBBox, flatten } from './document.ts';
import { extentZoomRange } from './normalize.ts';
import { groupParentCycles } from './groups.ts';
import { unknownExtensions } from './extensions.ts';
import type { Group, Layer, MapDocument, Slot, View } from './types.ts';
import { overlays } from './validate.ts';

export interface PlanEntry {
  layer: Layer;
  /** Index in the document's `layers` array. */
  index: number;
  slot: Slot;
  /** `visible` after exclusive groups are enforced. */
  visible: boolean;
  /** Set when an exclusive group turned this layer off. */
  hiddenByGroup?: boolean;
  opacity: number;
  /** Whether a `style` may apply to this source at all. */
  styleable: boolean;
  group?: Group;
}

export interface SwitcherGroup {
  group: Group;
  /** Members, top-most first (the conventional switcher order). */
  entries: PlanEntry[];
}

export interface SwitcherNode {
  kind: 'group' | 'layer';
  group?: SwitcherGroup;
  entry?: PlanEntry;
}

export interface RenderPlan {
  basemap?: Layer;
  /** Overlays in draw order, bottom to top, within each slot. */
  below: PlanEntry[];
  above: PlanEntry[];
  /** Every entry in document order, for the panel. */
  entries: PlanEntry[];
  view: ResolvedView;
  /** An authored `view.bbox` to fit precisely, when the document gave one. */
  fitBbox?: [number, number, number, number];
  /** Whether `view` was authored or defaulted. */
  viewIsDefault: boolean;
  maxBounds?: [number, number, number, number];
  minZoom?: number;
  maxZoom?: number;
  /** Groups then ungrouped layers, in the order the spec gives for the switcher. */
  switcher: SwitcherNode[];
  /**
   * Map-level status: the conditions that have no layer to report against —
   * an ignored `projection`, a group cycle, an exclusive group that had to
   * pick a winner. Every entry reads as an `approximated` for the document.
   */
  warnings: string[];
}

/** A `View` with `center` and `zoom` resolved: what the plan hands the map. */
export interface ResolvedView {
  center: [number, number];
  zoom: number;
  bearing?: number;
  pitch?: number;
}

const WORLD_VIEW: ResolvedView = { center: [0, 20], zoom: 1 };

/** A rough center/zoom for a box; a client with a map object refines it by
 * calling fitBounds (via the plan's `fitBbox`). This keeps the plan pure.
 *
 * "`bearing` and `pitch` apply to either form", so an authored view's two
 * angles ride along with the box rather than being lost with its center. */
function viewFromBbox(box: [number, number, number, number], from?: View): ResolvedView {
  const lon = (box[0] + box[2]) / 2;
  const lat = (box[1] + box[3]) / 2;
  const span = Math.max(Math.abs(box[2] - box[0]), 0.0001);
  const zoom = Math.max(0, Math.min(18, Math.log2(360 / span)));
  return {
    center: [lon, lat],
    zoom: Number(zoom.toFixed(2)),
    ...(from?.bearing !== undefined ? { bearing: from.bearing } : {}),
    ...(from?.pitch !== undefined ? { pitch: from.pitch } : {}),
  };
}

/** The default `view`: fit `extent.bbox`, else the union of layer bboxes, else the world. */
export function defaultView(doc: MapDocument): { view: ResolvedView; isDefault: true } {
  const box = effectiveBBox(doc);
  if (!box) return { view: { ...WORLD_VIEW }, isDefault: true };
  return { view: viewFromBbox(box), isDefault: true };
}

/**
 * Build the render plan.
 *
 * Step 3 of the algorithm — "Groups. Enforce exclusive visibility (last
 * visible member wins)" — is applied here: "If more than one member is
 * `visible` when the map loads, clients MUST show only the last in `layers`
 * order."
 */
export function buildRenderPlan(doc: MapDocument): RenderPlan {
  const warnings: string[] = [];
  const groups = new Map<string, Group>((Array.isArray(doc.groups) ? doc.groups : []).map((g) => [g.id, g]));

  // --- map-level status ---------------------------------------------------
  //
  // "Some conditions have no layer to report against: an unenforced `extent`,
  // an ignored `projection`, an unsupported document-level field. Clients
  // SHOULD report these at map level with the same vocabulary." `warnings` is
  // that list for this client; every entry below is an `approximated`.

  // A declared extension this client does not recognize: the fields are
  // carried, never drawn, so the reader may be seeing less than the document
  // asks for, and is told which identifier by name.
  for (const uri of unknownExtensions(doc)) {
    warnings.push(`Approximated: this document declares ${uri}, which this client does not implement; its fields are ignored.`);
  }

  // A MapLibre map draws WebMercatorQuad and nothing else here, and "a
  // display-only client … MUST report `approximated` at map level naming the
  // projection, rather than claim the document was honoured". (`102100` has
  // already been aliased to `EPSG:3857` at ingress.)
  const projection = doc.projection;
  const code = typeof projection === 'string' ? projection : typeof projection?.code === 'string' ? projection.code : undefined;
  if (code !== undefined && code !== 'EPSG:3857') {
    warnings.push(`Approximated: this map asks for ${code}; this client draws Web Mercator (EPSG:3857) and places the document's scale bounds accordingly.`);
  }

  // A cycle through `parent` makes the document invalid, but "a client that
  // finds one SHOULD treat the groups in it as top-level and report at map
  // level rather than hang" — which is what the flat switcher below does.
  const cyclicGroups = groupParentCycles(doc.groups);
  if (cyclicGroups.length) {
    warnings.push(
      `Approximated: ${cyclicGroups.map((id) => `"${id}"`).join(', ')} ${cyclicGroups.length === 1 ? 'is a group reachable' : 'are groups reachable'} from itself through parent; the cycle is read as top-level rather than followed.`,
    );
  }

  const entries: PlanEntry[] = overlays(doc).map((layer, index) => {
    const group = typeof layer.group === 'string' ? groups.get(layer.group) : undefined;
    return {
      layer,
      index,
      slot: layer.slot === 'above-labels' ? 'above-labels' : 'below-labels',
      visible: layer.visible !== false,
      opacity: typeof layer.opacity === 'number' ? Math.min(1, Math.max(0, layer.opacity)) : 1,
      styleable: styleApplies(layer.source),
      ...(group ? { group } : {}),
    };
  });

  // Exclusive groups: last visible member in `layers` order wins.
  for (const group of groups.values()) {
    if (group.visibility_mode !== 'exclusive') continue;
    const members = entries.filter((e) => e.group?.id === group.id);
    const visible = members.filter((e) => e.visible);
    if (visible.length <= 1) continue;
    const winner = visible[visible.length - 1];
    for (const member of visible) {
      if (member !== winner) {
        member.visible = false;
        member.hiddenByGroup = true;
      }
    }
    warnings.push(`Group "${group.title ?? group.id}" is exclusive and had ${visible.length} visible layers; showing only "${winner?.layer.title ?? winner?.layer.id}".`);
  }

  for (const entry of entries) {
    if (entry.layer.style !== undefined && !entry.styleable) {
      warnings.push(`Layer "${entry.layer.id}" has a style but its ${entry.layer.source.type} source delivers rendered imagery; the style is ignored.`);
    }
  }

  // `view.bbox` wins over `center`/`zoom`; a view with neither falls back to
  // the default (extent.bbox, else layer bboxes, else the world).
  const viewBbox = flatten(doc.view?.bbox);
  const authored = doc.view;
  const view: ResolvedView = viewBbox
    ? viewFromBbox(viewBbox, authored)
    : authored?.center !== undefined && authored.zoom !== undefined
      ? {
          center: authored.center,
          zoom: authored.zoom,
          ...(authored.bearing !== undefined ? { bearing: authored.bearing } : {}),
          ...(authored.pitch !== undefined ? { pitch: authored.pitch } : {}),
        }
      : defaultView(doc).view;

  // Switcher order: groups in `groups` order, then ungrouped layers in
  // `layers` order, top-most first within each.
  const switcher: SwitcherNode[] = [];
  for (const group of groups.values()) {
    const members = entries.filter((e) => e.group?.id === group.id).reverse();
    if (members.length) switcher.push({ kind: 'group', group: { group, entries: members } });
  }
  for (const entry of [...entries].reverse()) {
    if (!entry.group) switcher.push({ kind: 'layer', entry });
  }

  const maxBounds = flatten(doc.extent?.bbox);
  // `extent.zoom_range` is [min, max], BOTH inclusive — matching MapLibre's
  // map `minZoom`/`maxZoom` options directly (unlike a Layer's `maxzoom`,
  // which is exclusive). The 0.1.0 minzoom/maxzoom spelling reads as an alias.
  const zoomRange = extentZoomRange(doc.extent);

  return {
    ...(doc.basemap ? { basemap: doc.basemap } : {}),
    below: entries.filter((e) => e.slot === 'below-labels'),
    above: entries.filter((e) => e.slot === 'above-labels'),
    entries,
    view,
    ...(viewBbox ? { fitBbox: viewBbox } : {}),
    viewIsDefault:
      viewBbox === undefined && (authored?.center === undefined || authored.zoom === undefined),
    ...(maxBounds ? { maxBounds } : {}),
    ...(zoomRange.min !== undefined ? { minZoom: zoomRange.min } : {}),
    ...(zoomRange.max !== undefined ? { maxZoom: zoomRange.max } : {}),
    switcher,
    warnings,
  };
}

/** The ids, bottom to top, that a given slot should end up in. */
export function slotOrder(plan: RenderPlan, slot: Slot): string[] {
  return (slot === 'above-labels' ? plan.above : plan.below).map((e) => e.layer.id);
}

/**
 * Apply an exclusive group's rule to a user toggle: turning a member on turns
 * the others off. Returns the ids whose visibility changed.
 */
export function applyExclusiveToggle(plan: RenderPlan, id: string, visible: boolean): { id: string; visible: boolean }[] {
  const entry = plan.entries.find((e) => e.layer.id === id);
  if (!entry) return [];
  const changes: { id: string; visible: boolean }[] = [{ id, visible }];
  if (visible && entry.group?.visibility_mode === 'exclusive') {
    for (const other of plan.entries) {
      if (other !== entry && other.group?.id === entry.group.id && other.visible) changes.push({ id: other.layer.id, visible: false });
    }
  }
  return changes;
}

/** Attribution to show: map-level first, then every visible layer's. */
export function activeAttribution(doc: MapDocument, visibleIds: Set<string>): string[] {
  const out: string[] = [];
  if (doc.attribution) out.push(doc.attribution);
  if (doc.basemap?.attribution) out.push(doc.basemap.attribution);
  for (const layer of overlays(doc)) {
    if (visibleIds.has(layer.id) && layer.attribution) out.push(layer.attribution);
  }
  return [...new Set(out)];
}
