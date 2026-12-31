# MapLibre fork demo

`maplibregl.applyMapDocument(map, documentOrUrl)` built into MapLibre GL JS
itself, from [cholmes/maplibre-gl-js branch `cng-map`](https://github.com/cholmes/maplibre-gl-js/tree/cng-map).

`index.html` is that branch's `test/debug/map-document.html` pointed at the
committed production bundle (`maplibre-gl.mjs` + worker + css, built with
`npm run build-dist`) plus the hosted spec samples in the picker. To refresh
the bundle, rebuild in the fork and copy `dist/maplibre-gl.mjs`,
`dist/maplibre-gl-worker.mjs` and `dist/maplibre-gl.css` here.

The fork walks `alternates` (weighing `purpose`), honours `view.bbox`,
`extent.zoom_range`, `interaction`, `cng:label-boundary`, the RFC 7396
style merge-patch, the normative default portrayal, and reports layer
statuses in the spec's seven-term vocabulary.
