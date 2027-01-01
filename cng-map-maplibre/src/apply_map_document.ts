import {buildMapDocumentStyle, normalizeCrs} from './build_style.ts';
import {isMapDocument} from './map_document.ts';
import {getJSON} from './maplibre_internals.ts';

import type {Map as MapLibreMap} from 'maplibre-gl';
import type {
    BuiltMapDocument,
    MapDocumentSpecification,
    MapDocumentStatus,
    MapDocumentWarning
} from './map_document.ts';

/** Options for {@link applyMapDocument}. */
export type ApplyMapDocumentOptions = {
    /**
     * The URL a document passed as an object was retrieved from, against which its relative
     * references resolve. When a URL is passed instead of a document, that URL is the base.
     */
    baseUrl?: string;
    /** Whether to apply the document's opening `view` to the map. */
    applyView?: boolean;
    /**
     * How the camera moves to the document's opening view. `'fly'`, the default, animates
     * MapLibre's zoom-out/pan/zoom-in arc, so the document's layers load during the flight;
     * `'jump'` cuts straight there. A fly falls back to a jump when the reader prefers reduced
     * motion or when the move is too small to read as one.
     */
    animateView?: 'fly' | 'jump';
    /** Whether to apply the document's `extent` as navigation limits. */
    applyExtent?: boolean;
    /** Whether to apply the document's `interaction` as gesture settings. */
    applyInteraction?: boolean;
    /** Tile hosts to prefer over every other delivery. Defaults to `PREFERRED_TILE_HOSTS`. */
    preferredTileHosts?: string[];
};

/** What a map document turned into, and what the client needs to build its UI around it. */
export type MapDocumentResult = BuiltMapDocument & {
    /** The document as it was applied, which a client that was handed a URL does not otherwise hold. */
    document: MapDocumentSpecification;
};

/** The authority codes that all mean Web Mercator, which is the projection this renderer draws in. */
const WEB_MERCATOR_CODES = new Set(['EPSG:3857', 'EPSG:900913', 'EPSG:102100']);

/** The world, which is where a map with neither a view nor any stated extent opens. */
const WORLD: Bounds = [-180, -85.051129, 180, 85.051129];

/** Bounds as the map takes them: `[west, south, east, north]`. */
type Bounds = [number, number, number, number];

/** The bounds a document opens to when it states no `view`: its extent, else what its layers cover. */
export function defaultBounds(doc: MapDocumentSpecification): Bounds {
    if (doc.extent?.bbox) return bboxToBounds(doc.extent.bbox);

    const boxes = [doc.basemap, ...(doc.layers ?? [])]
        .filter(layer => layer?.bbox)
        .map(layer => bboxToBounds(layer.bbox));
    if (!boxes.length) return WORLD;

    return [
        Math.min(...boxes.map(box => box[0])),
        Math.min(...boxes.map(box => box[1])),
        Math.max(...boxes.map(box => box[2])),
        Math.max(...boxes.map(box => box[3]))
    ];
}

/** A 4- or 6-number STAC-style bbox as bounds, dropping the elevations of the 6-number form. */
function bboxToBounds(bbox: number[]): Bounds {
    return bbox.length === 6 ?
        [bbox[0], bbox[1], bbox[3], bbox[4]] :
        [bbox[0], bbox[1], bbox[2], bbox[3]];
}

/** A camera to compare against where the map already sits; fields left out count as unchanged. */
type CameraTarget = {center?: [number, number] | {lng: number; lat: number}; zoom?: number; bearing?: number; pitch?: number};

/**
 * Whether the reader asked the platform for reduced motion, in which case every flight is a jump.
 * MapLibre makes the same check inside `flyTo`, but only through the `Map`'s own media query hook;
 * checking here keeps the promise even where that hook is absent, and keeps this module's choice of
 * `flyTo` versus `jumpTo` honest.
 */
function prefersReducedMotion(): boolean {
    return typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
}

/** Whether the map already sits at the target, within less than a reader would see move. */
function atCamera(map: MapLibreMap, target: CameraTarget): boolean {
    if (target.center !== undefined) {
        const [lng, lat] = Array.isArray(target.center) ?
            target.center :
            [target.center.lng, target.center.lat];
        const current = map.getCenter();
        if (Math.abs(current.lng - lng) > 1e-6 || Math.abs(current.lat - lat) > 1e-6) return false;
    }
    if (target.zoom !== undefined && Math.abs(map.getZoom() - target.zoom) > 1e-3) return false;
    if (target.bearing !== undefined && Math.abs(map.getBearing() - target.bearing) > 1e-2) return false;
    if (target.pitch !== undefined && Math.abs(map.getPitch() - target.pitch) > 1e-2) return false;
    return true;
}

/** Frames the bounds: as a flight when asked and the move is real, instantly otherwise. */
function moveToBounds(map: MapLibreMap, bounds: Bounds, view: {bearing?: number; pitch?: number} | undefined, fly: boolean): void {
    const hasPose = view?.bearing !== undefined || view?.pitch !== undefined;
    const pose = hasPose ? {bearing: view?.bearing ?? 0, pitch: view?.pitch ?? 0} : {};

    if (fly) {
        const camera = map.cameraForBounds(bounds, pose);
        if (camera?.center && camera.zoom !== undefined) {
            const target: CameraTarget = {center: camera.center as CameraTarget['center'], zoom: camera.zoom, ...pose};
            if (!atCamera(map, target)) map.flyTo(target);
            return;
        }
    }

    map.fitBounds(bounds, {animate: false});
    if (hasPose) map.jumpTo(pose);
}

/** Moves the map to the document's opening camera, or frames what the document says it covers. */
function applyView(map: MapLibreMap, doc: MapDocumentSpecification, mode: 'fly' | 'jump'): void {
    const fly = mode !== 'jump' && !prefersReducedMotion();

    if (!doc.view) {
        moveToBounds(map, defaultBounds(doc), undefined, fly);
        return;
    }

    // The specification: a view's `bbox` wins over its `center` and `zoom` when both are given.
    if (doc.view.bbox) {
        moveToBounds(map, bboxToBounds(doc.view.bbox), doc.view, fly);
        return;
    }

    const target: CameraTarget = {bearing: doc.view.bearing ?? 0, pitch: doc.view.pitch ?? 0};
    if (doc.view.center !== undefined) target.center = doc.view.center;
    if (doc.view.zoom !== undefined) target.zoom = doc.view.zoom;

    if (fly && !atCamera(map, target)) {
        map.flyTo(target);
    } else {
        map.jumpTo(target);
    }
}

/**
 * Applies the document's `extent` as navigation limits. Both of `zoom_range`'s bounds are inclusive,
 * which is what the map's own `minZoom` and `maxZoom` mean, so they transfer unchanged.
 *
 * `minzoom`/`maxzoom` are the 0.1.0 spelling of the same pair, read as a legacy alias: publishers must
 * not write them, and a document carrying both means `zoom_range`.
 */
function applyExtent(map: MapLibreMap, doc: MapDocumentSpecification): void {
    const extent = doc.extent;
    if (!extent) return;

    if (extent.bbox) map.setMaxBounds(bboxToBounds(extent.bbox));

    const [min, max] = extent.zoom_range ?? [extent.minzoom, extent.maxzoom];
    if (min !== undefined) map.setMinZoom(min);
    if (max !== undefined) map.setMaxZoom(max);
}

/**
 * Applies the document's `interaction` as gesture settings. Every field defaults to `true`, so only
 * what a document takes away is applied — a map constructed with a handler already off keeps it off.
 *
 * MapLibre has one handler for pinch zoom and two-finger twist, so `touch_zoom: false` takes the
 * rotation with it; that is the one combination this renderer reports rather than honours.
 */
function applyInteraction(map: MapLibreMap, doc: MapDocumentSpecification, statuses: MapDocumentStatus[]): void {
    const interaction = doc.interaction;
    if (!interaction) return;

    if (interaction.scroll_zoom === false) map.scrollZoom.disable();
    if (interaction.drag_pan === false) map.dragPan.disable();
    if (interaction.drag_rotate === false) map.dragRotate.disable();
    if (interaction.keyboard === false) map.keyboard.disable();

    if (interaction.touch_zoom === false) {
        map.touchZoomRotate.disable();
        if (interaction.touch_rotate !== false) {
            statuses.push({status: 'approximated', reason: '`touch_rotate` is off as well: MapLibre pinches and twists with one handler, which `touch_zoom: false` disables whole.'});
        }
    } else if (interaction.touch_rotate === false) {
        map.touchZoomRotate.disableRotation();
    }
}

/**
 * The official extensions this plugin knows, by the short name in their identifier
 * `https://cholmes.github.io/cng-map-spec/extensions/<name>/schema.json`. Every one of the nine has
 * defined behaviour here: styles, groups, alternates and interaction are honoured; projections and
 * ogc-services degrade with a report; legends, popups and provenance are delivered on the layer
 * states for the embedding application to draw, which is all a rendering library should do with
 * them. A declared official extension outside this set is newer than this plugin and is reported.
 */
const KNOWN_EXTENSIONS = new Set([
    'styles', 'legends', 'popups', 'groups', 'projections',
    'provenance', 'alternates', 'ogc-services', 'controls', 'maplibre'
]);

const OFFICIAL_EXTENSION_PATTERN =
    /^https:\/\/cholmes\.github\.io\/cng-map-spec\/extensions\/([a-z-]+)\/(?:v[\d.]+\/)?schema\.json$/;

/** Reports any declared official extension this plugin does not know, once, at map level. */
function checkDeclaredExtensions(doc: MapDocumentSpecification, statuses: MapDocumentStatus[]): void {
    for (const id of doc.extensions ?? []) {
        const name = OFFICIAL_EXTENSION_PATTERN.exec(id)?.[1];
        if (name && !KNOWN_EXTENSIONS.has(name)) {
            statuses.push({status: 'approximated', reason: `The document declares the \`${name}\` extension, which this plugin does not know; its fields are ignored.`});
        }
    }
}

/** A projection other than Web Mercator, which this renderer presents on the sphere it knows. */
function checkProjection(doc: MapDocumentSpecification, warnings: MapDocumentWarning[], statuses: MapDocumentStatus[]): void {
    const projection = doc.projection;
    if (!projection) return;

    // `102100` is Esri's code for Web Mercator, which the specification requires to be read as
    // EPSG:3857, and `900913` is OSGeo's. A document spelling Web Mercator any of these ways is drawn
    // as authored, so there is nothing to report.
    if (WEB_MERCATOR_CODES.has(normalizeCrs(projection))) return;

    const message = `\`projection\` is \`${projection}\`; this renderer draws the document in Web Mercator. Use \`maplibre:projection\` to ask for a globe.`;
    warnings.push({message});
    statuses.push({status: 'approximated', reason: message});
}

/**
 * Shows a [Cloud-Native Map](https://github.com/cholmes/cng-map-spec) document on a map: its
 * basemap, its overlays interleaved at the basemap's label boundary, its opening view and its
 * navigation limits.
 *
 * A layer whose source this renderer cannot read is skipped and reported in `warnings` rather than
 * failing the document, which is what the specification asks of a client. The returned layer states
 * are what a layer switcher, a legend and a popup handler each need to address a document layer:
 * nothing of the document's UI is built here.
 *
 * @param map - The map to show the document on. Its style is replaced.
 * @param document - The document, or the URL of one.
 * @param options - See {@link ApplyMapDocumentOptions}.
 * @example
 * ```ts
 * const map = new Map({container: 'map'});
 * const {layers, warnings} = await applyMapDocument(map, 'https://maps.example.com/coffee.map.json');
 * for (const warning of warnings) console.warn(warning.message);
 * ```
 */
export async function applyMapDocument(
    map: MapLibreMap,
    document: MapDocumentSpecification | string,
    options: ApplyMapDocumentOptions = {}
): Promise<MapDocumentResult> {
    let doc: MapDocumentSpecification;
    let baseUrl = options.baseUrl;

    if (typeof document === 'string') {
        baseUrl = document;
        doc = await getJSON<MapDocumentSpecification>(document);
    } else {
        doc = document;
    }

    if (!isMapDocument(doc)) {
        throw new Error('Not a map document: `type` must be "Map" and `map_version` must be a string.');
    }

    const built = await buildMapDocumentStyle(doc, {baseUrl, preferredTileHosts: options.preferredTileHosts});
    checkProjection(doc, built.warnings, built.statuses);
    checkDeclaredExtensions(doc, built.statuses);

    map.setStyle(built.style);
    if (options.applyView !== false) applyView(map, doc, options.animateView ?? 'fly');
    if (options.applyExtent !== false) applyExtent(map, doc);
    if (options.applyInteraction !== false) applyInteraction(map, doc, built.statuses);

    return {...built, document: doc};
}
