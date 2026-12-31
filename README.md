# Cloud-Native Map spec demos

Reference implementations of the [Cloud-Native Map spec](https://github.com/cholmes/cng-map-spec).

Hosted demos: <https://cholmes.github.io/cng-map-spec-demos/> — built by
[`.github/workflows/pages.yml`](.github/workflows/pages.yml). After publishing
the repo, enable Pages once in Settings → Pages with **Source: GitHub Actions**.

| Directory | Renders with | Tests |
|---|---|---|
| [`remix/`](remix/) | MapLibre GL JS — remixable gallery web client (thumbnails, alternates, source status) | ~125 |
| [`deckgl/`](deckgl/) | deck.gl 10 over a MapLibre basemap | ~115 |
| [`openlayers/`](openlayers/) | OpenLayers — `applyMapDocument(olMap, doc)` | ~29 |
| [`qgis/`](qgis/) | QGIS plugin — opens `.map.json` as project state and exports back | ~87 |
| [`maplibre/`](maplibre/) | Stock MapLibre GL JS + [`cng-map-maplibre/`](cng-map-maplibre/) — `applyMapDocument(map, doc)` as a plugin; the same code is also built into [cholmes/maplibre-gl-js#cng-map](https://github.com/cholmes/maplibre-gl-js/tree/cng-map) as the native-integration exhibit | 89 |
| [`rustgis/`](rustgis/) | RustGIS web app (WebAssembly) with `project.importCngMap` — prebuilt, committed static bundle | upstream suite |

Each directory keeps its own README with details.

## QGIS plugin install

Download [`dist/qgis_cng_map.zip`](dist/qgis_cng_map.zip), then in QGIS:
**Plugins → Manage and Install Plugins → Install from ZIP**, pick the file,
and enable "Cloud-Native Map". Rebuild the zip with `qgis/make_zip.sh`.
