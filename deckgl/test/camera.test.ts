import { describe, expect, it } from 'vitest';

import {
  planCameraMove,
  prefersReducedMotion,
  viewIsEssentiallyUnchanged,
  type CameraState
} from '../src/camera.js';

const jamaica: CameraState = { center: [-77.4, 18.2], zoom: 9 };
const namibia: CameraState = { center: [15.37, -24.83], zoom: 10.5 };

describe('planCameraMove', () => {
  it('jumps unless the caller asks to fly', () => {
    expect(planCameraMove(jamaica, namibia)).toBe('jump');
    expect(planCameraMove(jamaica, namibia, { camera: 'jump' })).toBe('jump');
  });

  it('flies across the world when asked', () => {
    expect(planCameraMove(jamaica, namibia, { camera: 'fly' })).toBe('fly');
  });

  it('jumps for a reader who asked for reduced motion', () => {
    expect(planCameraMove(jamaica, namibia, { camera: 'fly', reducedMotion: true })).toBe('jump');
  });

  it('jumps when the view is the one already on screen', () => {
    expect(planCameraMove(jamaica, { ...jamaica }, { camera: 'fly' })).toBe('jump');
  });
});

describe('viewIsEssentiallyUnchanged', () => {
  it('is true for an identical view', () => {
    expect(viewIsEssentiallyUnchanged(jamaica, { ...jamaica })).toBe(true);
  });

  it('is false for any real zoom change', () => {
    expect(viewIsEssentiallyUnchanged(jamaica, { ...jamaica, zoom: 9.5 })).toBe(false);
  });

  it('is false when the map is rotated or tilted into place', () => {
    expect(viewIsEssentiallyUnchanged(jamaica, { ...jamaica, bearing: 30 })).toBe(false);
    expect(viewIsEssentiallyUnchanged(jamaica, { ...jamaica, pitch: 45 })).toBe(false);
  });

  /*
   * The tolerance is a fraction of the *view*, not a fixed number of degrees:
   * 0.02° is a rounding error at zoom 2 and several screens at zoom 14.
   */
  it('scales the tolerance with zoom', () => {
    const wide: CameraState = { center: [0, 0], zoom: 2 };
    expect(viewIsEssentiallyUnchanged(wide, { ...wide, center: [0.02, 0] })).toBe(true);
    const close: CameraState = { center: [0, 0], zoom: 14 };
    expect(viewIsEssentiallyUnchanged(close, { ...close, center: [0.02, 0] })).toBe(false);
  });

  it('measures longitude the short way round the antimeridian', () => {
    const a: CameraState = { center: [179.99, 0], zoom: 6 };
    const b: CameraState = { center: [-179.99, 0], zoom: 6 };
    expect(viewIsEssentiallyUnchanged(a, b)).toBe(true);
  });
});

describe('prefersReducedMotion', () => {
  it('is false where there is no matchMedia to ask', () => {
    expect(prefersReducedMotion()).toBe(false);
  });
});
