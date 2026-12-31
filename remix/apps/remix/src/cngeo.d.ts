// Ambient declarations for the @cngeo packages.
//
// They ship plain ESM + JSDoc with no `.d.ts` and no "types" field (a
// deliberate no-build experiment phase), so a strict TypeScript consumer has
// to declare the surface it uses. Only what this app calls is declared; the
// shapes are copied from the packages' own JSDoc.

declare module '@cngeo/spec' {
  export const VERSION: string;
  export type LayerKind = 'pmtiles-vector' | 'raster-tiles' | 'cog' | 'scenes' | 'geojson' | 'timeline' | 'table' | 'unsupported';
  export interface LayerAttribution {
    text?: string;
    license?: string;
    url?: string;
    shareAlike?: boolean;
    share_alike?: boolean;
  }
  export interface LayerSpec {
    spec: 'cng-layer/1.0';
    id: string;
    title: string;
    kind: LayerKind;
    source: Record<string, unknown>;
    style?: Record<string, unknown>;
    bbox?: [number, number, number, number];
    temporal?: [string | null, string | null];
    attribution: LayerAttribution[];
    group?: string;
    thumbnail?: string;
  }
  export const LAYER_SPEC: 'cng-layer/1.0';
  export const LAYER_KINDS: readonly LayerKind[];
  export const RENDERABLE_KINDS: readonly LayerKind[];
  export function validateLayerSpec(spec: unknown): LayerSpec;
  export function layerSlug(id: string): string;
  export class CngError extends Error {
    constructor(message: string, code?: string, options?: { cause?: unknown; context?: Record<string, unknown>; retryable?: boolean });
    code: string;
    context?: Record<string, unknown>;
  }
  export function isCngError(value: unknown): value is CngError;
  export function wkbToGeoJson(bytes: Uint8Array): unknown;
  export function unionBBoxes(boxes: number[][]): number[] | undefined;
}

declare module '@cngeo/maplibre' {
  import type { LayerSpec } from '@cngeo/spec';

  export interface LayerState {
    visible: boolean;
    opacity: number;
  }
  export interface RendererContext {
    map: import('maplibre-gl').Map;
    spec: LayerSpec;
    slug: string;
    addProtocol?: (name: string, handler: unknown) => void;
    deck: () => Promise<Record<string, unknown>>;
    note: (text: string) => void;
    redraw: () => void;
    fail: (cause: unknown) => void;
  }
  export interface LayerRenderer {
    add: (state: LayerState) => Promise<void>;
    remove: () => void;
    cancel?: () => void;
    setVisible: (visible: boolean) => void;
    setOpacity: (opacity: number) => void;
    styleLayerIds?: () => string[];
    deckLayers?: (state: LayerState, beforeId: string | undefined) => object[];
    handle?: () => unknown;
  }
  export interface LayerEntry {
    id: string;
    title: string;
    kind: string;
    visible: boolean;
    opacity: number;
    status: 'loading' | 'ready' | 'error';
    error?: Error & { code?: string };
    note?: string;
    bbox?: [number, number, number, number];
    attribution: Record<string, unknown>[];
    spec: LayerSpec;
  }
  export interface LayerManagerOptions {
    beforeId?: string | null;
    addProtocol?: (name: string, handler: unknown) => void;
    renderers?: Record<string, (ctx: RendererContext) => LayerRenderer>;
    loadDeck?: () => Promise<Record<string, unknown>>;
  }
  export class LayerManager {
    constructor(map: import('maplibre-gl').Map, options?: LayerManagerOptions);
    add(spec: unknown, options?: { visible?: boolean; opacity?: number; index?: number }): Promise<LayerEntry>;
    remove(id: string): void;
    setVisible(id: string, visible: boolean): void;
    setOpacity(id: string, opacity: number): void;
    move(id: string, toIndex: number): void;
    get(id: string): LayerEntry | null;
    list(): LayerEntry[];
    attribution(options?: { deckOnly?: boolean }): Record<string, unknown>[];
    on(event: 'change' | 'error', handler: (payload: { type?: string; id: string; error?: Error }) => void): () => void;
    settled(): Promise<void>;
    anchor(): string | undefined;
    destroy(): void;
  }
  export function registerLayerRenderer(kind: string, factory: (ctx: RendererContext) => LayerRenderer): void;

  /** Teach the deck module set the UTM and other projections a COG may be in. */
  export function registerKnownProjections(deck: Record<string, unknown>): void;
  /** The GeoTIFF decode pool this page can run, or undefined where a worker cannot start. */
  export function decodePoolFor(deck: Record<string, unknown>): Promise<unknown>;

  export function planStyle(input: { slug: string; styleJson: unknown; styleUrl: string }): {
    sources: Record<string, object>;
    layers: Record<string, unknown>[];
    note?: string;
  };
  export function opacityPaint(layer: { type?: string; paint?: Record<string, unknown> }, factor: number): Record<string, unknown>;
  export function defaultVectorStyle(input: { slug: string; url: string; vectorLayers: { id: string; geometry?: string }[] }): {
    sources: Record<string, object>;
    layers: Record<string, unknown>[];
  };
  export function attributionHtml(entries: Record<string, unknown>[]): string;

  export class GeocoderControl {
    constructor(options?: Record<string, unknown>);
    onAdd(map: import('maplibre-gl').Map): HTMLElement;
    onRemove(): void;
    on(event: string, handler: (payload: Record<string, unknown>) => void): () => void;
    clear(): void;
    focus(): void;
  }
  export function addAreaLayer(map: import('maplibre-gl').Map, options?: Record<string, unknown>): {
    setArea: (area: unknown) => void;
    fit: (options?: Record<string, unknown>) => void;
    remove: () => void;
  };
}

declare module '@cngeo/stac' {
  import type { LayerSpec } from '@cngeo/spec';
  export const VERSION: string;
  export function layersFromCollection(collection: Record<string, unknown>, options: { baseUrl: string }): LayerSpec[];
  export class CatalogIndex {
    constructor(url: string);
    load(): Promise<unknown>;
    search(query: Record<string, unknown>): Promise<{ results: Record<string, unknown>[]; total: number; facets: unknown }>;
    resolve(result: Record<string, unknown>): Promise<{ drawable: LayerSpec[]; undrawable: { title: string; kind: string; reason: string }[]; source: unknown }>;
    close(): void;
  }
}

declare module '@cngeo/geocoder-core' {
  export const DEFAULT_INDEX_URL: string;
  export const VERSION: string;
  export class Geocoder {
    constructor(options?: Record<string, unknown>);
    load(signal?: AbortSignal): Promise<unknown>;
    search(prefix: string, options?: Record<string, unknown>): Promise<Record<string, unknown>[]>;
    select(result: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
    close(): void;
    on(event: string, handler: (payload: unknown) => void): () => void;
  }
}

declare module 'flatgeobuf/lib/mjs/geojson.js' {
  /** With an ArrayBuffer/Uint8Array this returns a FeatureCollection synchronously. */
  export function deserialize(input: ArrayBuffer | Uint8Array): { type: 'FeatureCollection'; features: Record<string, unknown>[] };
}

declare module 'hyparquet' {
  export function parquetReadObjects(options: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  export function parquetMetadataAsync(file: unknown): Promise<Record<string, unknown>>;
  export function parquetSchema(metadata: unknown): Record<string, unknown>;
  export function asyncBufferFromUrl(options: { url: string }): Promise<unknown>;
  export function toJson(value: unknown): unknown;
}

declare module 'hyparquet-compressors' {
  export const compressors: Record<string, unknown>;
}
