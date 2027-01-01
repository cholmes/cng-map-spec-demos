/**
 * Getting the camera from where it is to where a document wants it.
 *
 * Opening a second document in a map that is already showing somewhere else
 * is a jump cut: the old scene is replaced mid-air and nothing says the two
 * places are related. MapLibre's `flyTo` gives the familiar arc instead —
 * zoom out, pan across, zoom back in — and because the overlays are built
 * while it runs, the new layers load during the flight rather than after it.
 *
 * What is *not* obvious is when an arc is wrong: the first document of a
 * session has nowhere to fly from, a reader who asked for reduced motion
 * should never be flown anywhere, and a document whose view is where the
 * camera already is should not swoop for nothing. That decision is this
 * module, kept pure so it can be tested without a map.
 */

export interface CameraState {
  center: [number, number];
  zoom: number;
  bearing?: number;
  pitch?: number;
}

/** How the camera should reach a document's view. */
export type CameraMode = 'jump' | 'fly';

export interface CameraPlanOptions {
  /** What the caller asked for. Default `"jump"`. */
  camera?: CameraMode;
  /** `prefers-reduced-motion: reduce`. A flight is downgraded to a jump. */
  reducedMotion?: boolean;
}

/** Shortest signed longitude difference, in degrees. */
function lngDelta(a: number, b: number): number {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

/**
 * Whether the two views are close enough that an arc would be theatre.
 *
 * "Close" is measured against the *target* view's own width — one world is
 * 360° across at zoom 0 and halves every zoom level — so the same test works
 * at continent scale and at street scale. A move shorter than a twentieth of
 * the view, with the zoom and the attitude unchanged, is a non-event.
 */
export function viewIsEssentiallyUnchanged(from: CameraState, to: CameraState): boolean {
  if (Math.abs(to.zoom - from.zoom) > 0.01) return false;
  if (Math.abs((to.bearing ?? 0) - (from.bearing ?? 0)) > 0.5) return false;
  if (Math.abs((to.pitch ?? 0) - (from.pitch ?? 0)) > 0.5) return false;
  const span = 360 / 2 ** Math.max(to.zoom, 0);
  const tolerance = span / 20;
  return (
    Math.abs(lngDelta(from.center[0], to.center[0])) <= tolerance &&
    Math.abs(to.center[1] - from.center[1]) <= tolerance
  );
}

/**
 * Decide how to move the camera. `"fly"` only ever comes back when the caller
 * asked for it, motion is welcome, and the move is worth animating.
 */
export function planCameraMove(
  from: CameraState,
  to: CameraState,
  options: CameraPlanOptions = {}
): CameraMode {
  if (options.camera !== 'fly') return 'jump';
  if (options.reducedMotion) return 'jump';
  if (viewIsEssentiallyUnchanged(from, to)) return 'jump';
  return 'fly';
}

/** Whether this environment asks for reduced motion. Safe off the browser. */
export function prefersReducedMotion(): boolean {
  if (typeof globalThis.matchMedia !== 'function') return false;
  try {
    return globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}
