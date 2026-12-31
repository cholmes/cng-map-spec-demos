# cng-map-openlayers

An [OpenLayers](https://openlayers.org) implementation of the
[Cloud-Native Map (CNG Map) specification](https://github.com/cholmes/cng-map-spec):
one function, `applyMapDocument(olMap, doc | url)`, that renders a CNG Map
document into an existing `ol/Map`.

OpenLayers is a deliberately different track from a MapLibre-based CNG
client: it speaks WMS, WMTS, XYZ, GeoJSON, MVT, OGC API - Tiles, and
Cloud-Optimized GeoTIFF *natively*, without a tiling proxy. That is this
implementation's whole reason for existing — it exercises the parts of the
spec a MapLibre client has to work around, and reports back on where the
spec and OpenLayers's own model agree or disagree.

## Run it

```sh
npm install
npm run dev      # demo at http://localhost:5183 (or next free port)
npm run build    # library build -> dist/ (~21 KB, ~7 KB gzipped)
npm run typecheck
npm test         # 53 unit tests, pure logic (no DOM/ol/Map involved)
```

The demo (`demo/`) has a dropdown of documents copied verbatim from the
spec repo: its `samples/` directory (every URL real and link-checked in
the spec's CI) in the main group, plus its `examples/` teaching documents
(intentionally broken `*.example.com` URLs, which exercise "skip the
layer, don't fail the map") in a clearly-labeled optgroup. The samples
run against live public services — a client-side-rendered Cloud-Optimized
GeoTIFF, OGC API - Tiles, WMS + WMTS, FlatGeobuf + GeoParquet, a 288 MB
PMTiles archive read via HTTP range requests, and a deliberately-broken
primary source that falls back through `alternates`.

The demo also imports and exports map documents. **Import** (file button,
or drag a `.map.json` anywhere onto the page) renders the document through
the same `applyMapDocument` path as the bundled examples and adds it to
the dropdown as `(imported) <title>` for the session. **Export** downloads
the loaded document as `<slugified-title>.map.json` with the current
camera written back into `view` (OL's Web Mercator center converted to
lon/lat, zoom as-is, rotation to `bearing`), the switcher's visibility
toggles written back to layer `visible`, every relative reference
absolutized against the document's own base URL (a re-save to a new
location MUST do this), and `thumbnail` dropped — a fork "MUST NOT carry
it over as the fork's own", and this library cannot regenerate one.
`exportMapDocumentWithReport` returns the same document plus the list of
what did not survive, which is what exporter conformance asks for. The
helpers (`getCurrentView`, `exportMapDocument`,
`serializeMapDocument`, `parseMapDocument`, `slugifyTitle`) are exported
by the library.

## API

```ts
import { applyMapDocument } from 'cng-map-openlayers';

const result = await applyMapDocument(map, './my-map.json'); // or a parsed doc object
// result.skippedLayerIds, result.warnings, result.baseUrl
```

Everything else (`wirePopups`, `getLegendPanels`, `applyGroupExclusivity`,
`setExclusiveLayer`, `findLayerById`, `getLayerPopup`, `resolutionAtZoom`,
and the full set of spec types) is exported from `src/index.ts` for
clients that want to build their own UI around the same primitives rather
than use the demo's.

## Support table

| Spec `source.type` | OL mechanism | Fidelity |
| --- | --- | --- |
| `maplibre-style` (basemap only) | `ol-mapbox-style`'s `apply()` onto a flattened run of OL layers | High for rendering; the spec's per-style-layer `slot` placement is coarser than the spec assumes — see friction #3 |
| `pmtiles` (vector) | `ol-pmtiles`'s `PMTilesVectorSource` + `ol/layer/VectorTile` | High. Header is probed eagerly (not lazily) so a broken archive can fail fast enough for `alternates` to kick in — see friction #10 |
| `pmtiles` (raster) | `ol-pmtiles`'s `PMTilesRasterSource` + `ol/layer/WebGLTile` | High |
| `tilejson` (vector) | Manual `ol/source/VectorTile` + `ol/format/MVT`, `urls` from `tiles`, source-layers from `vector_layers` | High |
| `tilejson` (raster) | `ol/source/TileJSON` (self-fetching) | High |
| `xyz` (raster) | `ol/source/XYZ` — `{-y}` for `scheme: tms`, `urls` for `servers`/`{s}`, `minZoom`/`maxZoom` for `min_tile_zoom`/`max_tile_zoom` (OL overzooms past `max_tile_zoom` natively) | High |
| `xyz` (`format: mvt`) | `ol/source/VectorTile` + `ol/format/MVT` | High |
| `cog` | `ol/source/GeoTIFF` + `ol/layer/WebGLTile` — the track's headline case, the *only* one of this spec's clients that decodes a COG client-side with no tiling service in between | `bidx`/`rescale`/`nodata` honored; `resampling` approximated (bilinear/nearest only, no cubic/lanczos); `colormap_name`/`colormap`/`color_formula`/`expression` **not applied** — see friction #4 |
| `geojson` (href or inline `data`) | `ol/format/GeoJSON` + `ol/source/Vector` | High |
| `geoparquet` | Whole file via `hyparquet` (WKB → GeoJSON decoded internally), then `ol/format/GeoJSON` | High for correctness once a CRS-identifier bug was fixed (friction #13); no bbox-scoped partial read (whole-file, by design — see friction #14) |
| `flatgeobuf` | `flatgeobuf`'s own `flatgeobuf/ol` loader (its packed R-tree answers a bbox-scoped range request) + `ol/source/Vector` | High |
| `ogc-tiles` (vector) | `ol/source/OGCVectorTile` — `href` *is* the tileset resource, which is exactly this OL source's `url` option | High — a very close fit, see friction #6 for the one real gap found. The tileset resource is read first so the templated `item` link can be found **by relation** (no path is ever guessed from `href`): no such link, or a matrix set that is not WebMercatorQuad-like, and the layer is reported `skipped` with the reason naming it |
| `ogc-tiles` (raster) | `ol/source/OGCMapTile` | High, with the same two pre-flight checks |
| `wms` | `ol/source/TileWMS` (`LAYERS`/`STYLES`/`FORMAT`/`TRANSPARENT`) | High; `dimensions` best-effort uppercased into params |
| `wmts` | `ol/format/WMTSCapabilities` + `optionsFromCapabilities()` — always fetches GetCapabilities, even when `href` looks like a tile template | High; `dimensions` **not applied** — see friction #5 |

Spec-level features, independent of source type:

| Feature | OL mechanism | Note |
| --- | --- | --- |
| `style` (MapLibre Layer Style profile) | `ol-mapbox-style`'s `applyStyle()`/`stylefunction()` against a synthetic one-source style doc | Full expression support (`match`, `interpolate`, zoom stops, …) since this *is* MapLibre's own style engine |
| `opacity` | `layer.setOpacity()` | Simpler and more correct than a MapLibre client, which must multiply every `paint` property's own opacity — see friction #8 |
| `visible` | `layer.setVisible()` | Direct |
| `minzoom`/`maxzoom` (layer) | `layer.setMinZoom()`/`setMaxZoom()` with an epsilon nudge | OL's semantics are the mirror image of the spec's — see friction #1 |
| `extent.zoom_range` | `View`'s `minZoom`/`maxZoom` | No translation needed — see friction #1. The 0.1.0 `extent.minzoom`/`maxzoom` spelling is read as a legacy alias (never written back) |
| `groups` (`exclusive`) | Load-time: keep last-visible member; `setExclusiveLayer()` for UI wiring | Direct |
| `view`/`extent` | `ol/View` `center`/`zoom`/`rotation`/`extent` constraint, or `view.fit()` | OL supports extent constraints natively; MapLibre clients have to reimplement this as a pan/zoom guard |
| `slot`/label-boundary | Splice overlay layers into `map.getLayers()` at the computed boundary | Coarser than the spec's model for most real basemap styles — see friction #3, the single most important finding in this list |
| `popup` / `tooltip` | `wirePopups()`: an `ol/Overlay` each, `forEachFeatureAtPixel` filtered by `cng-popup`/`cng-tooltip` layer properties; `tooltip` rides `pointermove` so touch never sees it | The removed `popup.trigger` is read as a legacy alias (`"hover"` becomes a tooltip), never written |
| `highlight` | Hovered feature drawn into an unmanaged vector overlay; vector-tile `RenderFeature`s converted via `toFeature()` | Imagery deliveries report the layer `approximated` (no feature at the pixel to indicate) |
| `interaction` | `setActive()` on OL's default interactions: `scroll_zoom`→`MouseWheelZoom`, `drag_pan`→`DragPan`, `drag_rotate`→`DragRotate`, `touch_zoom`→`PinchZoom`, `touch_rotate`→`PinchRotate`, `keyboard`→`KeyboardPan`+`KeyboardZoom` | One-to-one; OL has no pitch, so `drag_rotate` governs rotation only |
| `projection` (string or object) | `projectionCode()` normalizes to the authority code (`102100` → `EPSG:3857`); a `def` the client cannot register is surfaced as a warning | OL ships only 3857/4326; register other CRSs via proj4 before `applyMapDocument` |
| `local` source | Layer skipped with the file's `name` as the reason | Per spec: working-document-only source type |
| `legend` | `getLegendPanels()`: pure read of `cng-legend` layer/map properties, in render order | No subscription — callers re-call on visibility change, same as the demo does |
| `source.alternates` | Walk `[source, ...alternates]`, first to build wins | See frictions #10 and #11 |
| `thumbnail` | Not rendered (nothing to render) | No warning emitted — this is correct per how the field is meant to be used |

## Spec friction and design decisions

Numbered so the spec maintainers can jump straight to the ones that
matter. Each one says what in the spec or in OL forced a decision, and
what was decided.

### 1. Zoom semantics: inclusive/exclusive mismatch, and a free win for the zoom-vs-resolution debate

The spec's `minzoom`/`maxzoom` on a **Layer Object** are min-inclusive,
max-exclusive (`zoom === minzoom` visible, `zoom === maxzoom` not). OL's
`layer.minZoom`/`maxZoom` are the mirror image: min-*exclusive*,
max-*inclusive*. `src/zoom.ts` translates with a `1e-6` epsilon nudge in
each direction so `zoom === minzoom` stays visible and `zoom === maxzoom`
becomes invisible, matching the spec exactly. This needs no such
translation for **extent**-level `minzoom`/`maxzoom` (`View`'s own
`minZoom`/`maxZoom`), since both the spec and OL treat those as inclusive
on both ends.

Separately: the spec's zoom is defined against `WebMercatorQuad`, and
OL's default `View` already uses exactly that tile grid — there is no
conversion needed at all for `view`/`extent` zoom values. This is worth
surfacing directly into the zoom-vs-resolution debate with the STAC maps
extension: OpenLayers's whole API *thinks in resolutions* (`view.resolution`,
`layer.minResolution`/`maxResolution`), which is the STAC maps extension's
own model, not the WebMercatorQuad-zoom model this spec chose. `src/zoom.ts`
exports `resolutionAtZoom(zoom, latitudeDeg)`, implementing the spec's own
inline conversion formula, specifically so a resolution-based consumer (or
a future resolution-based profile of this spec) has a tested reference
conversion to build from.

### 2. OL's native opacity model is strictly simpler than MapLibre's

Spec `opacity` on a Layer Object is one number. OL applies it with one
call, `layer.setOpacity()`, composited once at the layer level. A
MapLibre-based client has no such single knob — it has to multiply every
individual `paint` property's own opacity (`fill-opacity`, `line-opacity`,
`icon-opacity`, `text-opacity`, …) by the Layer Object's `opacity`, for
every style layer the Layer Object produced, and keep that multiplication
correct across `updateSource`/style re-binding. This implementation never
has to think about that — worth noting as a case where the spec's design
assumption (opacity is one number) maps far more naturally onto some
renderers than others.

### 3. `slot`/label-boundary: the most important finding in this report

The spec's rendering algorithm asks a client to find a basemap style's
label boundary (first symbol layer with `text-field`, else first symbol
layer, else the end) and splice each overlay layer's *style layers* either
just before or just after it. `src/basemap.ts` implements exactly that
heuristic (`findLabelBoundaryLayer`) — the problem is what happens next.

`ol-mapbox-style`'s `apply()` does not keep one OL layer per MapLibre style
layer. It merges every **consecutive run of style layers that share the
same `source`** into a single OL layer (a layer with no `source`, like
`background`, always starts a new run — see `groupIntoRuns` in
`src/basemap.ts`, which replicates this exactly, discovered by reading
`ol-mapbox-style/src/apply.js`'s `processStyle()` directly). This is an
entirely reasonable performance decision for a canvas/WebGL renderer, but
it means `slot` can only ever be honored at the granularity of *runs*, not
individual style layers — and for a typical real basemap style, that
granularity is far coarser than the spec's model assumes.

Quantified against this demo's own basemap, OpenFreeMap's Liberty style:

```
111 total MapLibre style layers
  -> 3 OL layers after ol-mapbox-style's run-merging
  -> run sizes: [1, 1, 109]
```

Every fill, line, and symbol layer in the entire style — background and
hillshade aside — shares one `openmaptiles` vector source and collapses
into **one** OL `VectorTileLayer`. The spec's label-boundary layer
(`waterway_line_label`, a `text-field` symbol layer) sits deep inside that
109-layer run, not at its start. There is no OL layer boundary there to
splice into. In this OL+`ol-mapbox-style` implementation, `below-labels`
for a style like this one does not mean "under the text" — it means
"under *every* polygon and line of the basemap too," because the only
splice point available is before that one giant run, not inside it.

This is **not an inherent spec limitation** — a native MapLibre GL client
keeps every style layer distinct in its own `layers` array (it draws them
one at a time regardless of shared `source`) and so *can* genuinely insert
a new style layer between any two existing ones, achieving real
below-labels-above-polygons placement. It is specific to this
implementation's choice of renderer: OL's per-layer canvas/WebGL model
plus `ol-mapbox-style`'s performance-motivated run-merging, together, cost
the flexibility that MapLibre's own renderer has to spare.

**Practical effect on this demo:** several examples originally written to
use `below-labels` (WMS/WMTS alternate base imagery, FlatGeobuf countries,
PMTiles buildings) rendered *invisible* under the real basemap once tested
live in a browser — not a build error, not a caught exception, just
silently painted-over. They were switched to `above-labels`, each with a
description explaining why; see `demo/examples/wms-wmts.map.json`,
`vector-files.map.json`, and `pmtiles.map.json`.

**Where this leaves `below-labels`/`above-labels` in the spec:** the field
itself is sound and worth keeping — it is this implementation's
*execution* of it that is coarse. A profile note acknowledging that
clients may only support run/group-granularity placement (rather than
individual style-layer granularity) would make the field's guarantees
honest across renderer families, the same way `alternates` already makes
honest the gap between "every client speaks GeoTIFF" and "almost none do."

**Resolved: the spec took this finding and this implementation follows
it.** [Degraded placement](https://github.com/cholmes/cng-map-spec#degraded-placement)
now names this exact renderer family ("OpenLayers via `ol-mapbox-style`:
OpenFreeMap Liberty's 111 style layers collapse to 3 layers, run sizes
1/1/109, with the label boundary buried inside the 109") and settles what
to do: place every overlay **above the whole basemap** and report each
affected layer `approximated` — never splice under the basemap's fills
and lines, because "a `below-labels` overlay spliced in at the only
available boundary disappears under buildings and casings, which is worse
than ignoring the field". That is exactly the silent-invisibility bug
described above, which is why the examples had to be rewritten by hand.
`labelSplit()` in `src/basemap.ts` now takes the seam only when the label
boundary *starts* a run that maps one-to-one onto an OL layer, and
otherwise returns a reason that `applyMapDocument` reports once per
`below-labels` layer in `statuses` — except on a basemap-less document,
where "there are no labels for `below-labels` to be below", nothing is
lost by putting every overlay above the empty basemap, and the spec
forbids the report outright. A basemap publisher can get exact
placement back by declaring the boundary: an empty `symbol` layer with the
reserved id `cng:label-boundary`, which `findLabelBoundaryLayer` prefers
to the `text-field` heuristic.

### 4. COG `colormap_name`/`colormap`/`color_formula`/`expression` are not applied

`ol/layer/WebGLTile`'s `style` option can express all of these (as an
`["interpolate", ["linear"], ...]`-style expression over band values), but
doing so faithfully means either shipping a copy of every named
colormap's stops or compiling GDAL's `color_formula`/band-math
`expression` mini-languages into OL style expressions — both out of scope
here. A warning is surfaced per the spec's "skip and inform" rule, applied
at the *field* level (the rest of the layer, raw bands with `bidx`/
`rescale`/`nodata` honored, still renders) rather than skipping the whole
layer.

### 5. WMTS `dimensions` are not applied

`optionsFromCapabilities()` builds a source from `{layer, matrixSet,
style, projection}`; the spec's `dimensions` field (for things like a time
dimension) has no corresponding `WMTS` source option in OL without hand
building the `TileGrid`/`dimensions` request parameters ourselves. A
warning is surfaced; the WMTS source still builds and renders its default
dimension values.

### 6. One real gap in the `ogc-tiles` source type: no `source_layers` restriction field

The spec's binding rule for named-layer sources is "tested against the
data itself, further restricted by `source_layers` when given" — but
`source_layers` is currently only defined as an additional field for the
`pmtiles` source type, not `ogc-tiles` (confirmed directly against
`json-schema/schema.json`). In practice this cost nothing here:
`ol-mapbox-style`'s own per-feature `source-layer` matching (against each
MVT feature's real `layer` property) does the restriction correctly even
with every style layer passed through unfiltered. But a
`tile_matrix_set`/collection-aware `ogc-tiles` fetch could in principle
expose its layer names up front the same way a TileJSON's `vector_layers`
does — worth considering adding `source_layers` to `ogc-tiles` too, for
symmetry and so validators/style editors can offer the same
autocompletion/restriction UX pmtiles already gets.

### 7. Multiple Layer Objects sharing one `ogc-tiles` href fetch independently

The natural way to style several themes (land/water/woodland fill rules
vs. a roads line rule) out of one OGC API - Tiles vector tileset is
several Layer Objects, each with its own `ogc-tiles` source pointing at
the *same* `href` — see `demo/examples/ogc-api-tiles.map.json`. Each
Layer Object here gets its own `ol/source/OGCVectorTile` instance, so the
same tiles get fetched (and separately parsed/cached) once per Layer
Object, not once for the whole tileset. The browser's HTTP cache still
avoids a second network round-trip, but the MVT parse happens twice. A
shared-source optimization (one `OGCVectorTile` behind several style
functions) is possible but adds real complexity for a case the spec
doesn't currently have a lighter-weight shape for (there's no "one
source, many Layer Objects" source-sharing construct in the Map Object
today).

### 8. (see #2 above — opacity)

### 9. OpenLayers's native format coverage is this track's whole value proposition

Worth stating plainly, since it's the positive mirror of frictions #3–#7:
WMS, WMTS, XYZ, OGC API - Tiles, and Cloud-Optimized GeoTIFF are all
first-class OL sources with no proxy, no custom tile-fetch glue, and
(mostly) no vendor-extension escape hatch needed. A MapLibre-based CNG
client has to either proxy these through a tile-rewriting service or skip
them; this implementation renders every one of them directly, which is
exactly the gap in client diversity the task set out to probe.

### 10. `alternates`: most OL sources are lazy, so only some source types can fail fast enough to matter

The spec's `alternates` fallback only works if "the containing source"
can be observed to fail *before* the map considers the layer built.
Most OL sources are lazy — constructing `new ol/source/XYZ(...)` or
`new ol/source/TileWMS(...)` never touches the network; failures surface
tile-by-tile, at paint time, with no single moment to call "this source
failed." Only the source types that eagerly fetch *something* during
build can meaningfully participate:

- `wmts` (fetches GetCapabilities, unless `source.template` lets it skip
  that document entirely, which the spec now says a client SHOULD do),
- `tilejson` (fetches the TileJSON document itself),
- `geoparquet` (fetches/parses the whole file),
- `maplibre-style` basemaps (fetch the style document),
- `cog` (see #11 below — added specifically for this), and
- `pmtiles` — **but this required a real fix**, not just an observation:
  the original code only probed the archive's header when `data_type` was
  omitted, and on a failed probe just warned and defaulted to `"vector"`
  rather than throwing. That silently defeated `alternates` for PMTiles
  entirely — a completely unreachable archive would still "build
  successfully." Fixed to always probe the header first (even when
  `data_type` is given, to cross-check it) and throw on failure. Per the
  spec's `data_type` precedence rule the header is also what the archive is
  *rendered* as — "`data_type` is a declaration, not the truth" — with the
  mismatch surfaced as a warning rather than an error.

Everything else — `xyz`, `wms`, `geojson`-by-`href`, `flatgeobuf`, plain
`ogc-tiles` — builds synchronously or near-synchronously and will not
benefit from `alternates` the way the spec's prose seems to invite; their
failures only show up as missing tiles/features after the fact, not a
build-time error `applyMapDocument` can act on. This is worth either
calling out explicitly in the spec (alternates are most useful for the
source types above) or leaving as an acknowledged per-client fidelity gap.

A second, smaller finding: a fallback that **succeeds** (after one or more
earlier candidates failed) is still worth surfacing. The original
implementation only recorded a warning when *every* candidate failed; a
silently-successful fallback left no trace that the canonical source was
actually down. Both `buildSourceLayerWithAlternates`
(`src/sources/index.ts`) and `resolveBasemap` (`src/basemap.ts`) now push
an informational warning — `used alternate #N (type) after N earlier
candidate(s) failed: ...` — even on success; see
`demo/examples/source-alternates.map.json`'s warnings panel for this live.

### 11. COG + `alternates`/sequential layer loading needed a bounded-time fix, not just a lazy/eager classification

`ol/source/GeoTIFF`'s constructor is synchronous and never touches the
network directly — like most OL sources (#10) — but it kicks off its own
metadata fetch (`fromSource()`) in the background regardless. Left alone,
a broken COG `href` "builds" with no error at all, then **rejects an
unawaited internal promise moments later as an uncaught
`AggregateError`** — invisible to `applyMapDocument`'s per-layer
try/catch, so the layer is neither skipped-and-warned nor does it benefit
from `alternates`. This was caught directly: the spec's own
`remix.map.json` example (a fake `cog` href) logged exactly this
uncaught-rejection pattern in the browser console during testing.

Fixed by awaiting the source's own `getView()` (resolves once the
metadata fetch succeeds) before returning the built layer — this both
surfaces a real, catchable error and makes COG sources participate in
`alternates` like the other eager-validating types in #10.

That fix exposed a second, more important issue:
`applyMapDocument` builds overlay layers **sequentially**, one `await` at
a time (see its own doc comment and `src/applyMapDocument.ts`). Awaiting a
slow-to-fail host — a real, resolvable domain with nothing listening on
that path, as opposed to an RFC 2606 `.invalid` name that refuses
instantly — can take many seconds at the TCP/TLS level, and with eager
COG validation in place that now blocks *every later layer* behind it, not
just the broken one. This was directly reproduced: the same
`remix.map.json` fake-COG example hung the whole map on "Loading…" for
over 20 seconds before this was addressed. The fix applied here is local
and pragmatic — `buildCogSource` now races `getView()` against an 8-second
timeout and treats a timeout as a build failure (clean skip + warning,
same as any other failure) — but the deeper architectural question is
whether `applyMapDocument` should build independent layers concurrently
(e.g. `Promise.allSettled`, reassembling in original order) rather than
sequentially. That would fix this class of problem generally rather than
per-source-type, at the cost of requests firing in parallel instead of in
a predictable one-at-a-time order; left as a reasonable follow-up rather
than done here, to keep the layer-building control flow's error semantics
easy to reason about for this track's scope.

(Note: racing a timeout doesn't cancel the underlying fetch — OL's own
promise keeps running and may still log a late, uncaught rejection after
the timeout fires. That's cosmetic noise at that point, not a functional
problem, since the layer has already been correctly skipped.)

### 12. `thumbnail`: a pure no-op, as expected

The Map Object's new optional `thumbnail` (URL or small data URI) has
nothing for this library to do with it — there's no "map thumbnail" UI
surface in a client built around `applyMapDocument`. It's read but
otherwise ignored, with no warning (there being a thumbnail at all isn't
something to warn about). A demo/editor UI layered on top of this library
would be the natural place to actually display it.

### 13. GeoParquet: a real, silent-failure bug found via this spec's own canonical example file

`hyparquet`'s `geoparquet: true` default option decodes GeoParquet's WKB
geometry column straight to GeoJSON geometry objects — no manual WKB
parsing needed at all, better than the "best effort, skip-with-warning"
scope this source type was budgeted for going in. But getting the
*projection* right surfaced a real bug, found directly against this
spec's own `examples/example.parquet` fixture (a 5-country Natural Earth
excerpt including Fiji, Canada, and the USA):

GeoParquet 1.0+'s default CRS is a PROJJSON object whose `id` is
`{authority: "OGC", code: "CRS84"}` — not the legacy `EPSG:4326` code.
The original code built a data-projection string by simple concatenation
(`` `${crsId.authority}:${crsId.code}` ``), producing `"OGC:CRS84"`.
`ol/proj`'s `get()` silently returns `null` for a code it doesn't
recognize, and `ol/format/GeoJSON` then treats a falsy `dataProjection` as
"no transform needed" — so this **did not throw**, it just silently
skipped reprojection, leaving every feature's coordinates in raw lon/lat
degrees while OL rendered them as if they were already EPSG:3857 meters.
The practical effect: every feature collapsed to within a few hundred map
units of the origin (off the coast of west Africa) — invisible at any
normal zoom, with no warning, no error, and (per #10) no help from
`alternates` either, since the layer "succeeded."

Fixed by checking `getOlProjection(dataProjection)` and falling back to
`EPSG:4326` (with a warning) for any code OL can't resolve — safe because
every CRS identifier in practical GeoParquet use for geographic data
(`OGC:CRS84`, `EPSG:4326`, `EPSG:4258`, …) shares the same lon/lat
coordinate ordering OL's `EPSG:4326` already assumes.

A smaller, separate finding from the same fixture: Fiji's `MultiPolygon`
crosses the antimeridian (ring coordinates touch exactly ±180°). Reprojected
to Web Mercator without antimeridian splitting, it stretches across the
*entire* world width as one feature rather than appearing as a compact
shape at Fiji's actual location — a cosmetic rendering artifact inherited
from `ol/format/GeoJSON`'s reprojection (it does not split antimeridian-
crossing geometries), not something source-type-specific to fix here, but
worth flagging for anyone validating against this fixture visually.

One more minor note on the same fixture: some GeoParquet integer columns
(`gdp_md_est` in this file) decode through `hyparquet` as JS `BigInt`, not
`Number`. This implementation's popup renderer already handles that fine
(`String(bigint)` doesn't throw), but it's worth flagging for anyone
building a style expression or further processing over GeoParquet-derived
properties — a plain arithmetic or `JSON.stringify` on such a property
will throw or misbehave where an all-`Number` assumption holds.

### 14. GeoParquet reads the whole file — no bbox-scoped partial read

Unlike `flatgeobuf`'s packed R-tree (a real bbox-scoped range request,
see `demo/examples/vector-files.map.json`'s description), there is no
row-group/bbox-aware partial read here. This is the honest "best effort"
this source type's task scope asked for; a loader using GeoParquet's
`bbox` covering column and/or Parquet column statistics to skip
irrelevant row groups would be the natural, and valuable, follow-up —
GeoParquet files are commonly far larger than this spec's own 28 KB
example fixture.
