/**
 * The parts of MapLibre's own `src/util/test/util.ts` the map-document tests use, vendored so that
 * the suite runs against the published `maplibre-gl` package instead of a checkout of the library.
 *
 * `null_gl.ts` beside this file is MapLibre's, copied verbatim.
 */
import {onTestFinished, vi} from 'vitest';
import {Map} from 'maplibre-gl';
import {NullWebGL2RenderingContext} from './null_gl.ts';

import type {MapOptions} from 'maplibre-gl';

/** A map in a 200x200 container, not interactive and with an empty style, as the library's own helper makes. */
export function createMap(options: Partial<MapOptions> = {}): Map {
    const container = window.document.createElement('div');
    Object.defineProperty(container, 'clientWidth', {value: 200, configurable: true});
    Object.defineProperty(container, 'clientHeight', {value: 200, configurable: true});

    return new Map({
        container,
        interactive: false,
        attributionControl: false,
        maplibreLogo: false,
        trackResize: true,
        style: {version: 8, sources: {}, layers: []},
        ...options
    });
}

let originalGetContext: typeof HTMLCanvasElement.prototype.getContext | undefined;

/** Hands the map a WebGL 2 context that records calls and draws nothing. */
function setNullGLGetContext(): void {
    originalGetContext ??= HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type: string, attributes?: any): any {
        if (type === 'webgl2') return new NullWebGL2RenderingContext(this, attributes);
        return originalGetContext.call(this, type, attributes);
    } as any;
}

/** The jsdom gaps a `Map` falls into: no WebGL, no performance marks, no `matchMedia`, no `ResizeObserver`. */
export function beforeMapTest(): void {
    setNullGLGetContext();

    window.performance.mark = vi.fn();
    window.performance.clearMeasures = vi.fn();
    window.performance.clearMarks = vi.fn();

    Object.defineProperty(window, 'matchMedia', {
        writable: true,
        value: vi.fn().mockImplementation(query => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn()
        }))
    });

    global.ResizeObserver = class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    } as unknown as typeof ResizeObserver;

    onTestFinished(() => {
        HTMLCanvasElement.prototype.getContext = originalGetContext;
    });
}
