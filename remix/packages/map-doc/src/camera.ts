import type { ResolvedView } from './render-plan.ts';

/**
 * How an engine should move the camera to a document's opening view.
 *
 * `fly` is MapLibre's `flyTo` arc — zoom out if needed, pan over, zoom in —
 * started before the layers finish loading, so the flight covers the wait.
 * `jump` is today's behavior: the camera is simply placed.
 */
export type CameraTransition = 'jump' | 'fly';

/**
 * Cap on a flight's length. `flyTo` scales its duration with distance, and a
 * fresh page opens on the world, so an uncapped flight to a city block runs
 * many seconds while the reader waits. Long hops get faster, not longer.
 */
export const FLY_MAX_DURATION_MS = 3200;

const WORLD_TILE = 512;

/** Shortest angular distance between two bearings, in degrees. */
function bearingDelta(a: number, b: number): number {
  const d = Math.abs((a - b) % 360);
  return Math.min(d, 360 - d);
}

/**
 * Whether two views are close enough that animating between them would read
 * as a stutter rather than a move: within ~2 screen pixels at the deeper of
 * the two zooms, and with no visible zoom, bearing, or pitch change.
 */
export function viewDeltaNegligible(from: ResolvedView, to: ResolvedView): boolean {
  const scale = WORLD_TILE * 2 ** Math.max(from.zoom, to.zoom);
  const dx = (Math.abs(from.center[0] - to.center[0]) / 360) * scale;
  const dy = (Math.abs(from.center[1] - to.center[1]) / 360) * scale;
  return (
    dx <= 2 &&
    dy <= 2 &&
    Math.abs(from.zoom - to.zoom) <= 0.02 &&
    bearingDelta(from.bearing ?? 0, to.bearing ?? 0) <= 0.5 &&
    Math.abs((from.pitch ?? 0) - (to.pitch ?? 0)) <= 0.5
  );
}

/**
 * Decide how to move the camera when a document is applied.
 *
 * - No current view to leave from (the map has not drawn yet): place it.
 * - The reader asked for reduced motion: place it.
 * - The move would not be visible: place it, so trivial deltas don't animate.
 * - Otherwise: fly. The flight starts from wherever the map is — the world
 *   view on a fresh page, or the previous document's view on a switch — which
 *   is exactly the zoom-out/pan/zoom-in arc.
 *
 * The destination is the same either way; only the transition differs.
 */
export function planCameraTransition(
  from: ResolvedView | undefined,
  to: ResolvedView | undefined,
  options: { reducedMotion?: boolean } = {},
): CameraTransition {
  if (!from || options.reducedMotion) return 'jump';
  // An unknowable destination (a bounds fit the engine could not resolve to
  // center/zoom) still flies: fitBounds animates its own way there.
  if (!to) return 'fly';
  return viewDeltaNegligible(from, to) ? 'jump' : 'fly';
}
