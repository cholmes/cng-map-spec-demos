import type Map from 'ol/Map.js';
import type Interaction from 'ol/interaction/Interaction.js';
import MouseWheelZoom from 'ol/interaction/MouseWheelZoom.js';
import DragPan from 'ol/interaction/DragPan.js';
import DragRotate from 'ol/interaction/DragRotate.js';
import PinchZoom from 'ol/interaction/PinchZoom.js';
import PinchRotate from 'ol/interaction/PinchRotate.js';
import KeyboardPan from 'ol/interaction/KeyboardPan.js';
import KeyboardZoom from 'ol/interaction/KeyboardZoom.js';
import type { InteractionObject } from './types.js';

/**
 * The spec's Interaction Object maps one-to-one onto OL's default
 * interactions (every spec field defaults to `true`, and every one of
 * these classes is in `ol/interaction.defaults()`):
 *
 *   scroll_zoom  -> MouseWheelZoom
 *   drag_pan     -> DragPan
 *   drag_rotate  -> DragRotate        (OL's alt+shift+drag rotate)
 *   touch_zoom   -> PinchZoom
 *   touch_rotate -> PinchRotate
 *   keyboard     -> KeyboardPan + KeyboardZoom
 *
 * The one semantic gap: the spec's `drag_rotate` covers "bearing and
 * pitch", and OL has no pitch — DragRotate changes rotation only, which
 * is the honest OL rendering of the field.
 */
const INTERACTION_CLASS_MAP: ReadonlyArray<readonly [keyof InteractionObject, ReadonlyArray<new (...args: never[]) => Interaction>]> = [
  ['scroll_zoom', [MouseWheelZoom]],
  ['drag_pan', [DragPan]],
  ['drag_rotate', [DragRotate]],
  ['touch_zoom', [PinchZoom]],
  ['touch_rotate', [PinchRotate]],
  ['keyboard', [KeyboardPan, KeyboardZoom]],
] as const;

/**
 * Which spec Interaction Object field (if any) governs one OL
 * interaction instance. Pure; exported for tests and for callers that
 * manage interactions themselves.
 */
export function interactionField(interaction: Interaction): keyof InteractionObject | undefined {
  for (const [field, classes] of INTERACTION_CLASS_MAP) {
    if (classes.some((cls) => interaction instanceof cls)) return field;
  }
  return undefined;
}

/**
 * Decide whether one OL interaction should be active under a document's
 * `interaction` object. Every spec field defaults to `true`, and OL
 * interactions the spec doesn't name (DoubleClickZoom, DragZoom, …) are
 * left alone (`undefined`). Pure; exported for tests.
 */
export function interactionActive(interaction: Interaction, spec: InteractionObject | undefined): boolean | undefined {
  const field = interactionField(interaction);
  if (field === undefined) return undefined;
  return spec?.[field] ?? true;
}

/**
 * Apply a document's `interaction` object to a map's existing
 * interactions via `setActive()`. Called with `undefined` (no
 * `interaction` in the document) it re-enables every governed
 * interaction — so loading a second document clears the first one's
 * restrictions.
 */
export function applyInteraction(map: Map, spec: InteractionObject | undefined): void {
  map.getInteractions().forEach((interaction) => {
    const active = interactionActive(interaction, spec);
    if (active !== undefined) interaction.setActive(active);
  });
}
