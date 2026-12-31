/**
 * The two pieces of MapLibre that `src/map_document/` used from inside the library and that the
 * public `maplibre-gl` package does not export under those names.
 *
 * Both are thin: the point of the plugin is that native integration needs nothing privileged.
 */
import {config} from 'maplibre-gl';

import type {AddProtocolAction} from 'maplibre-gl';

/**
 * The handler `addProtocol` registered for a URL's scheme, or nothing.
 *
 * MapLibre keeps the registry on the publicly exported `config`, so the one-line body of the
 * library's own internal `getProtocol` transcribes unchanged.
 */
export function getProtocol(url: string): AddProtocolAction | undefined {
    return config.REGISTERED_PROTOCOLS[url.substring(0, url.indexOf('://'))];
}

/** Whether a URL names a scheme the browser itself fetches, as against one `addProtocol` serves. */
function isNetworkUrl(url: string): boolean {
    return !url.includes('://') || /^https?:|^file:/.test(url);
}

/**
 * Fetches a JSON document, through a registered protocol where the URL names one.
 *
 * This stands in for the library's internal `getJSON`. It prefers `XMLHttpRequest`, which every
 * browser and every test double has, and which — unlike `fetch` — reports a `file://` document
 * rather than refusing it, so a document opened from disk still resolves its stylesheets.
 */
export async function getJSON<T>(url: string): Promise<T> {
    if (!isNetworkUrl(url)) {
        const load = getProtocol(url);
        if (load) {
            const response = await load({url, type: 'json'}, new AbortController());
            return response.data as T;
        }
    }

    return new Promise<T>((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('GET', url, true);
        request.responseType = 'text';
        request.setRequestHeader('Accept', 'application/json');
        request.onerror = () => reject(new Error(request.statusText || `Could not fetch ${url}`));
        request.onload = () => {
            // A `file://` read answers with status 0 and a body, which is a success.
            if (!((request.status >= 200 && request.status < 300) || request.status === 0) || request.response === null) {
                reject(new Error(`${request.status} ${request.statusText}`.trim() || `Could not fetch ${url}`));
                return;
            }
            try {
                resolve(JSON.parse(request.response) as T);
            } catch (error) {
                reject(error as Error);
            }
        };
        request.send();
    });
}
