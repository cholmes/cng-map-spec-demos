# cng-map-maplibre

[Cloud-Native Map](https://github.com/cholmes/cng-map-spec) document support for MapLibre GL JS,
as a plugin over the published `maplibre-gl` package.

```ts
import {Map} from 'maplibre-gl';
import {applyMapDocument} from 'cng-map-maplibre';

const map = new Map({container: 'map', style: {version: 8, sources: {}, layers: []}});
const {layers, warnings} = await applyMapDocument(map, 'https://maps.example.com/coffee.map.json');
for (const warning of warnings) console.warn(warning.message);
```

`applyMapDocument` replaces the map's style with the document's, moves the camera to its opening
view, applies its `extent` as navigation limits and its `interaction` as gesture settings, and
returns one state per document layer — id, title, status, the style layer ids it expanded to, its
popup and legend — so that a layer switcher, a legend and a popup handler can each be built against
it. Nothing of the document's UI is built here.

A layer whose source this renderer cannot read is skipped and reported rather than failing the
document, which is what the specification asks of a client. Statuses use the specification's
seven-term vocabulary (`loading`, `loaded`, `approximated`, `hidden`, `hidden-by-group`, `skipped`,
`failed`), and the terms that require a reason carry one.

## What it handles

- `alternates`, weighing `purpose` as the specification asks
- `view.bbox` over `view.center`/`zoom`, and the default view from `extent` or the layer extents
- `extent.zoom_range` (with the 0.1.0 `minzoom`/`maxzoom` read as a legacy alias) and `extent.bbox`
- `interaction`
- the `cng:label-boundary` slot, with a fallback for basemaps that publish none
- the RFC 7396 merge patch of inline style layers over a referenced stylesheet
- the specification's normative default portrayal for a data source with no style
- exclusive groups, `opacity`, zoom bounds, sprites and glyphs from layer stylesheets
- the `maplibre:` vendor extension — terrain, sky, light, projection, transition, paint overrides

## Exports

`applyMapDocument`, `buildMapDocumentStyle` (fetches, then merges), `mergeMapDocument` (a pure
function of JSON, for a renderer that resolves documents its own way), `mergePatch`,
`defaultBounds`, `chooseDelivery`, `deliversVectorData`, `labelBoundaryIndex`, `isRenderableCrs`,
`normalizeCrs`, `resolveReference`, `resolveTemplate`, `isMapDocument`, `LABEL_BOUNDARY_ID`,
`MAP_DOCUMENT_VERSION`, `MAPLIBRE_EXTENSION_SCHEMA`, `TERRAIN_SOURCE_ID`, plus the document and
status types.

## Install, build, test

Peer dependency: `maplibre-gl` ^6. `pmtiles` and a COG protocol are the caller's to register with
`addProtocol`; a layer whose protocol is missing is reported as `skipped` with that as the reason.

```sh
npm ci
npm test        # 89 tests, vitest + jsdom, against the published maplibre-gl
npm run build   # dist/ — ESM plus .d.ts, built by tsc
```

`dist/` is not committed; CI builds it.

## Where this came from, and where it is going

This is an extraction of `src/map_document/` from
[cholmes/maplibre-gl-js tree `cng-map`](https://github.com/cholmes/maplibre-gl-js/tree/cng-map),
with the two library internals it used — `getJSON` and `getProtocol` — reworked against public API.
The fork remains as the exhibit of what native integration inside MapLibre would look like; this
package is how the same code is used today, and the two carry the same test suite.

The package is expected to move to the [`@cngeo` widgets monorepo](https://github.com/cholmes/cng-map-widgets)
as `@cngeo/map-maplibre` once it has some momentum. It lives here, beside the demo that uses it,
until then.
