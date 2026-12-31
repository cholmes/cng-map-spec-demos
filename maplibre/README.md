# MapLibre plugin demo

Stock MapLibre GL JS plus [`cng-map-maplibre`](../cng-map-maplibre/), the plugin
that reads a Cloud-Native Map document:

```js
import * as maplibregl from 'maplibre-gl';
import {applyMapDocument} from 'cng-map-maplibre';
```

The page loads MapLibre from the official npm dist files, unmodified, and
resolves both bare specifiers through an import map. Nothing about reading a map
document needs a patched renderer.

`index.html` is a document picker — five built-in documents and the eleven hosted
spec samples — over a layer switcher, a legend and popups, all built from what
`applyMapDocument` returns.

## Building it

```sh
(cd ../cng-map-maplibre && npm ci && npm run build)
./assemble.sh                      # ../site/maplibre
python3 -m http.server -d ../site 8000
```

`assemble.sh` copies this directory, `maplibre-gl.mjs`, `maplibre-gl-worker.mjs`
and `maplibre-gl.css` from `cng-map-maplibre/node_modules/maplibre-gl/dist` into
`vendor/`, and the built plugin into `cng-map-maplibre/`.
[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) runs the same two
steps.

## The fork

[cholmes/maplibre-gl-js tree `cng-map`](https://github.com/cholmes/maplibre-gl-js/tree/cng-map)
stays as the exhibit of what the same support looks like built into the library
itself — the case for upstreaming it. The plugin carries that branch's
`src/map_document/` sources and its whole test suite, so the two stay honest
about each other.

The plugin walks `alternates` (weighing `purpose`), honours `view.bbox`,
`extent.zoom_range`, `interaction`, `cng:label-boundary`, the RFC 7396 style
merge-patch, the normative default portrayal, and reports layer statuses in the
spec's seven-term vocabulary.
