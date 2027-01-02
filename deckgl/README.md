# cng-map-deckgl

A [deck.gl](https://deck.gl) implementation of the
[Cloud-Native Map specification](https://github.com/cholmes/cng-map-spec) (v0.1.0).

**MapLibre GL draws the basemap. Nothing else.** Every overlay layer in the
map document is drawn by deck.gl, with the document's MapLibre style JSON
translated into deck.gl layer props.

That split is the point. The spec says drawing rules are "MapLibre style JSON,
**unmodified**". MapLibre GL can honour that by construction — it *is* the
reference implementation of the style language. deck.gl cannot: it has no
expression language, no glyph pipeline, no sprite atlas, and its accessors are
plain functions that are not re-evaluated when the camera moves. So this
repository is a stress test of a specific claim: *can a renderer that is not
MapLibre honour a MapLibre stylesheet?* The answer is **mostly, with a
measurable list of exceptions**, and that list — the
[translation-loss table](#translation-loss-table) — is the main deliverable.

Everything the implementation could not do faithfully is surfaced at runtime as
a **diagnostic**, not swallowed. The demo page shows them. Each one carries a
status from the spec's closed
[Layer status](https://github.com/cholmes/cng-map-spec#layer-status)
vocabulary — `loading`, `loaded`, `approximated`, `hidden`, `hidden-by-group`,
`skipped`, `failed` — at layer or map scope, so a broken map described here
and in another client is described the same way.

---

## Running it

```bash
npm install
npm run dev        # demo at http://localhost:5173
npm run check      # typecheck + 241 tests + library build
```

Other scripts: `npm run build` (library → `dist/`), `npm run build:demo`
(static demo → `dist-demo/`), `npm test`, `npm run typecheck`.

Requires Node 20+ and a WebGL2 browser.

### Using the library

```ts
import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { applyMapDocument } from 'cng-map-deckgl';

setWorkerUrl(maplibreWorkerUrl);

const map = new MapLibreMap({
  container: 'map',
  style: { version: 8, sources: {}, layers: [] },
  // MapLibre asks for a context without antialiasing and interleaved deck.gl
  // shares it. Ask for it here, or accept hard line edges.
  canvasContextAttributes: { antialias: true }
});
await map.once('load');

const cng = await applyMapDocument(map, 'https://example.org/a.map.json', {
  interleaved: true,            // default; see "The slot measurement"
  onPopup: (p) => console.log(p?.rows),    // click popups
  onTooltip: (t) => console.log(t?.rows),  // hover tooltips (null on leave)
  onDiagnostics: (d) => console.table(d)
});

cng.switcher();                       // layer-switcher model
cng.setLayerVisible('fields', false); // enforces exclusive groups
console.table(cng.diagnostics);
```

`createCngMap(container, docOrUrl, options)` builds the MapLibre map for you.

### Demo documents

The demo's selector has three groups, vendored by
`node scripts/sync-examples.mjs` (set `CNG_MAP_SPEC_DIR` if the spec repo is
not a sibling checkout) — edit those documents in the spec repo and re-run the
sync, never in `demo/maps/`. **Spec samples** is `cng-map-spec/samples/`, the
corpus whose every URL is real and link-checked in the spec's CI (one sample,
`source-alternates.map.json`, has a deliberately 404ing primary source whose
raster alternate renders instead — documented in its description). **Teaching
documents (placeholder URLs)** is `cng-map-spec/examples/`: `remix.map.json`'s
hosts are `example.com` placeholders, nothing renders by design, and the
output is diagnostics, not a failed map.

**deck.gl-specific** documents are this repo's own, exercising behaviours the
corpus does not cover:

| Document | What it exercises |
| --- | --- |
| Overture places, Paris | PMTiles vector with an *inline* style: `match` on a string, `interpolate` over `["zoom"]`, a `filter`, a text symbol layer, popups, a hover `tooltip`, `highlight`, an authored legend |
| US counties | FlatGeobuf whole-file read, one feature set portrayed by several style layers (including a `filter` toggle), an exclusive group, a gradient legend, `extent` limits |
| Alternates, slots and raster | `source.alternates`, two label layers differing only in `slot` (the slot measurement below), `xyz` raster, `maplibre:paint-overrides`, a `data:` URI `thumbnail`, inline `geojson` |

---

## Unreleased-spec (post-0.1.0) coverage

Tracking the spec repo's Unreleased changelog:

- **`extent.zoom_range: [min, max]`** (both inclusive) drives
  `setMinZoom`/`setMaxZoom`. The 0.1.0 `extent.minzoom`/`maxzoom` spelling
  is read as a legacy alias; the exporter rewrites it and never writes it.
- **`tooltip`** (Popup shape, on hover) is delivered through `onTooltip`,
  driven by deck.gl `onHover`; `null` is sent when the pointer leaves.
  **`popup.trigger` is removed**: `trigger: "hover"` reads as a tooltip,
  and the exporter drops `trigger` in every case.
- **`highlight`** uses deck.gl's native `autoHighlight`. Picking costs a
  render pass (per pointer move once hover picking is on), so `pickable`
  is set only on layers declaring `popup`, `tooltip` or `highlight`.
  Imagery deliveries (BitmapLayer tiles: raster, COG, WMS) cannot pick
  features: `highlight` there is reported `approximated`, `tooltip`/`popup`
  ignored with a diagnostic, and a basemap `tooltip` is `approximated`
  (MapLibre draws the basemap outside deck.gl's picking pass).
- **`interaction`** maps onto MapLibre's camera handlers (`scrollZoom`,
  `dragPan`, `dragRotate`, `keyboard`, `touchZoomRotate`). MapLibre folds
  pinch-zoom and two-finger rotate into one handler, so
  `touch_zoom: false` + `touch_rotate: true` is reported `approximated`.
- **`local` sources** are skipped with the file's name in the diagnostic;
  alternates of a `local` source are still walked.
- **`purpose` on alternates**: a `lower-fidelity` or `rendered` entry is
  never *preferred* over a readable earlier delivery, but is still used
  when nothing before it is supported.
- `style_spec`, the `projection` object form (code `102100` reads as
  `EPSG:3857`), `source.crs`/`source.auth`, `group.parent` and legend
  `values` parse without breaking; none changes rendering here yet.

## Architecture

```
map document
   │
   ├── basemap ──────────────► MapLibre GL  (the only thing MapLibre draws)
   │     • maplibre-style loaded whole, minus center/zoom/bearing/pitch/
   │       projection/terrain/sky/light
   │     • xyz / pmtiles-raster / tilejson-raster / wms synthesised into a
   │       minimal raster style
   │     • label boundary = the layer with the reserved id
   │       `cng:label-boundary` if the style declares one, else the first
   │       symbol layer with a text-field
   │
   └── layers[] ─────────────► deck.gl via MapboxOverlay (interleaved)
         • source  → sources/*.ts  → features[] or a tile getter
         • style   → style/expressions.ts (compile) → style/translate.ts
                     → one deck.gl layer per (map layer × style layer)
         • slot    → beforeId = label boundary
```

**Why interleaved rather than overlaid.** `MapboxOverlay({interleaved: true})`
puts deck.gl layers inside MapLibre's own layer stack, sharing one WebGL2
context and one canvas, which makes `beforeId` — and therefore `slot` — work.
Overlaid mode is supported (`interleaved: false`) and is the right choice if
you need deck.gl's own picking behaviour or a second overlay, but it cannot
honour `slot` at all. Both are measured below.

**Why `TileLayer` and not `MVTLayer`.** `MVTLayer` overrides both `getTileData`
and `renderSubLayers`, which is exactly the pair needed to fan a single tile
fetch out to one sublayer per style layer while applying the spec's binding
rules. A plain `TileLayer` with our own `getTileData` keeps one fetch per tile
and N sublayers per tile — the shape the spec's merge rules describe.

**Why one deck.gl layer per style layer.** A MapLibre style layer is a draw
with its own paint, filter and geometry-type restriction. deck.gl's
`GeoJsonLayer` draws everything it is given, so each style layer gets a
pre-filtered view of the data. The upside is that `filter` and the
geometry-type rules are evaluated in JavaScript exactly as the MapLibre
specification defines them. The downside is CPU time and no vertex sharing.

**Dependency note.** The loaders.gl side wants **5**, which merged packages
(`@loaders.gl/mvt` → `@loaders.gl/tiles/mvt`, `@loaders.gl/geotiff` →
`@loaders.gl/raster/geotiff`); 4.x compiles in but fails at runtime.
`@loaders.gl/flatgeobuf` has no 5.x release, so the `flatgeobuf` package is
used directly.

deck.gl itself is pinned to **9.4**, not 10, and the reason is the GPU COG
path below. Three consequences, all deliberate:

- **loaders.gl 4 vs 5.** deck.gl 9.4 declares a peer dependency on
  `@loaders.gl/core` ^4.4.3. This project needs 5 for `@loaders.gl/raster`
  and `@loaders.gl/tiles/mvt`, so `.npmrc` sets `legacy-peer-deps=true` and
  deck.gl gets its own nested 4.4 for the image loading it does internally —
  the only loaders.gl API it calls is `load`/`parse`, unchanged across the
  major.
- **MapLibre 6.** deck.gl 9's overlay is `MapboxOverlay` from
  `@deck.gl/mapbox` (deck.gl 10's `@deck.gl/maplibre` and its
  `MapLibreOverlay` do not exist at 9.4). `MapboxOverlay` reads
  `map.transform`, which MapLibre 6 removed, so `applyMapDocument` installs a
  read-only stand-in for it — the canvas height is all the overlay actually
  needs, because MapLibre hands custom layers the real near and far planes in
  `renderParameters`.
- **Moving back to 10** means giving up the GPU COG path until
  `@developmentseed/deck.gl-raster` supports luma.gl 10.

---

## Translation-loss table

Per MapLibre construct: **faithful** (indistinguishable from MapLibre at pitch
0), **approximated** (drawn, but it will not match), **dropped** (absent, with
a diagnostic). Every row is reported at runtime; a dropped construct reports as
`approximated` — the layer is still drawn, just not as authored — and a style
layer that cannot be drawn at all reports as `skipped`.

### Expressions (`src/style/expressions.ts`)

| Construct | Status | Notes |
| --- | --- | --- |
| Literals, `literal`, `get`, `has`, `id`, `properties` | faithful | |
| `geometry-type` | faithful | normalised to the simple type, as MapLibre does |
| `match`, `case`, `step`, `coalesce` | faithful | |
| `interpolate` with `["linear"]` / `["exponential", b]` | faithful **per evaluation** | see *zoom* below for when it is evaluated |
| `interpolate` with `["cubic-bezier", …]` | approximated | easing treated as linear between stops |
| `interpolate-hcl`, `interpolate-lab` | approximated | mixed in sRGB; mid-ramp hues shift |
| Comparison, `all`/`any`/`!`, `in`, `index-of`, `slice`, `length`, `at` | faithful | |
| Arithmetic, `min`/`max`, `abs`/`round`/`floor`/`ceil`/`sqrt`/`ln`/`log10`/`log2`, trig | faithful | |
| String ops: `concat`, `downcase`, `upcase`, `to-string` | faithful | |
| Type ops: `to-number`, `to-boolean`, `to-color`, `typeof`, assertions | faithful | |
| `rgb`/`rgba`/`to-rgba` | faithful | |
| `let` / `var` | faithful | |
| `["zoom"]` | **approximated** | the single biggest loss — see below |
| `format` | approximated | sections concatenated; per-section `font-scale`, `text-color` and inline images dropped (deck.gl `TextLayer` draws one string in one style) |
| `number-format` | approximated | mapped to `Intl.NumberFormat`; rounding may differ at edges |
| `random` | approximated | MapLibre seeds per feature; this re-rolls per accessor call |
| `feature-state`, `heatmap-density` (outside `heatmap-color`), `line-progress`, `accumulated`, `image`, `within`, `distance`, `collator`, `resolved-locale`, `pitch`, `distance-from-center` | **dropped** | they read renderer state deck.gl does not expose; evaluate to `undefined`, so the MapLibre property default applies |
| Legacy filter syntax (`["==", "key", v]`, `!in`, `!has`, `none`, `$type`, `$id`) | faithful | converted to modern expressions first |
| Legacy `{stops, base, property, type}` functions | faithful (property/zoom), approximated (zoom-and-property) | a zoom-and-property function is collapsed to its property dimension at the current zoom |

**`["zoom"]` is the structural loss.** A deck.gl accessor is called when the
layer's data or `updateTriggers` change, *not* every frame. MapLibre
interpolates zoom-dependent paint on the GPU, continuously. Zoom dependence is
detected at compile time (`Compiled.zoomDependent`), and the translation then
splits on a second question — does the property *also* vary per feature?

| | deck.gl form | bound to | fidelity |
| --- | --- | --- | --- |
| zoom only (e.g. `line-width` over `["zoom"]`) | a constant (a uniform) | the live zoom, every `move` | **faithful**: follows the camera continuously, as MapLibre does |
| zoom **and** feature (e.g. `fill-opacity` interpolating towards `["get", "o"]`) | an accessor feeding a GPU attribute | the quantised zoom (`zoomStep`, default `0.25`) | **approximated**: stair-steps in `zoomStep` increments |
| a `filter` reading `["zoom"]` | the selected feature set | the quantised zoom | **approximated**: features appear and disappear on bucket boundaries |

Only the second and third rows cost anything: regenerating an attribute means
walking every feature and re-uploading, and for a polygon layer deck.gl also
re-tessellates. `TranslatedStyleLayer.attributeZoomDependent` is true for
exactly those cases, and it is what the `zoom expressions` diagnostic reports.
A document whose zoom ramps are feature-independent — which is most of them —
now pays nothing at all for zoom, and loses no fidelity either.

To make that split real, a rebuild has to be a genuine no-op when nothing
changed, so `data` and `extensions` keep their identity between rebuilds
(`cachedSelectFeatures`, keyed on the source feature array and the style
layer) and `TileLayer.getTileData` is a single closure per layer rather than a
fresh arrow function per frame. Before this, every rebuild handed deck.gl a
new `data` array, which re-tessellated the whole feature set: the demo's
3,221-county FlatGeobuf spent over a second of blocked main thread per
`zoomStep` crossing, roughly 3 fps during a zoom gesture.

A faithful implementation would need the zoom input pushed into a shader
uniform — i.e. a custom deck.gl layer per MapLibre layer type. That is a far
larger project than a prop mapping, and it is the honest answer to "can a
non-MapLibre renderer honour MapLibre style JSON": yes for *values*, not for
*the camera as an input to values*.

### Paint and layout

| MapLibre | deck.gl | Status |
| --- | --- | --- |
| **fill** | | |
| `fill-color`, `fill-opacity` | `getFillColor` (opacity folded into alpha) | approximated¹ |
| `fill-outline-color` | `stroked` + `getLineColor`, 1px | approximated — MapLibre draws a non-scaling hairline |
| `fill-antialias` | — | dropped; deck.gl always antialiases |
| `fill-pattern` | — | **dropped** (no sprite atlas) |
| `fill-translate`, `fill-sort-key` | — | dropped |
| **line** | | |
| `line-color`, `line-opacity` | `getLineColor` | approximated¹ |
| `line-width` | `getLineWidth` + `lineWidthUnits: 'pixels'` | faithful |
| `line-cap: round`, `line-join: round` | `lineCapRounded`, `lineJointRounded` | faithful |
| `line-cap: square`, `line-join: bevel` | butt / miter | approximated |
| `line-dasharray` | `PathStyleExtension` `getDashArray`, scaled by width | approximated — LineStrings only; polygon rings stroked by the same layer stay solid; patterns longer than one dash+gap pair are truncated |
| `line-offset` | `PathStyleExtension` `getOffset` (multiples of width) | approximated — LineStrings only |
| `line-gradient`, `line-pattern`, `line-blur`, `line-gap-width`, `line-miter-limit`, `line-translate`, `line-sort-key` | — | **dropped** |
| **circle** | | |
| `circle-color`, `circle-opacity` | `getFillColor` | approximated¹ |
| `circle-radius` | `getPointRadius` + `pointRadiusUnits: 'pixels'` | faithful at pitch 0 |
| `circle-stroke-color`/`-width`/`-opacity` | `getLineColor` / `getLineWidth` | faithful |
| `circle-pitch-scale`, `circle-pitch-alignment` | — | dropped — differs in tilted views |
| `circle-blur`, `circle-translate`, `circle-sort-key` | — | dropped |
| **symbol** | | |
| `text-field` (expression or `{token}`) | `TextLayer` `getText` | faithful |
| `text-size`, `text-color`, `text-opacity` | `getSize`, `getColor` | faithful |
| `text-font` | `fontFamily` heuristic | **approximated** — MapLibre fetches SDF glyph PBFs from the style's `glyphs` template; deck.gl rasterises a local browser font. Non-Latin scripts and any brand font will differ |
| `text-halo-color` | `outlineColor` | faithful |
| `text-halo-width` | `outlineWidth` ≈ `2·halo/size` | approximated — deck.gl's outline width is relative to the SDF radius, not pixels |
| `text-anchor`, `text-offset` | `getTextAnchor`/`getAlignmentBaseline`/`getPixelOffset` | faithful |
| `text-transform` | applied to the text | faithful |
| `text-max-width` | `maxWidth` | approximated — different wrap algorithm |
| `text-allow-overlap: false` | `CollisionFilterExtension` | **approximated** — a screen-space occlusion test that drops whole labels; MapLibre collides on glyph boxes with `text-padding` and variable anchors, so *which* labels survive differs |
| `symbol-placement: line` | labels at the first coordinate | approximated — deck.gl cannot flow text along a path |
| `icon-image` and all `icon-*` | — | **dropped** — no sprite atlas; an icon-only symbol layer is skipped entirely |
| `text-letter-spacing`, `text-writing-mode`, `text-rotation-alignment`, `text-variable-anchor`, `text-halo-blur`, `symbol-sort-key`, `symbol-z-order`, `symbol-spacing` | — | dropped |
| **fill-extrusion** | | |
| `-color`, `-opacity`, `-height` | `getFillColor`, `getElevation`, `extruded` | approximated — different lighting model |
| `fill-extrusion-base` | — | **dropped** — deck.gl extrudes from the ground plane, so floating volumes sit down |
| `-vertical-gradient`, `-pattern`, `-translate` | — | dropped |
| **heatmap** | | |
| `heatmap-weight`, `-radius`, `-intensity`, `-opacity` | `HeatmapLayer` props | approximated |
| `heatmap-color` | `colorRange`, sampled at 6 stops | **approximated** — MapLibre ramps continuously over density; the kernel shape also differs |
| **raster / hillshade / background** over a data source | — | unsupported; the style layer is skipped |
| **Structural** | | |
| `filter` | evaluated in JS before the data reaches deck.gl | **faithful** |
| `layout.visibility` | `visible` | faithful |
| style-layer `minzoom`/`maxzoom` | computed per rebuild, `[min, max)` | faithful |
| `source-layer` binding | per-style-layer tile filtering; `source_layers` is the restriction on every tiled vector delivery, a style layer naming no `source-layer` is kept, and the layers the restriction leaves unbound are counted in a report | faithful |
| Sprites (merge rule 4) | — | **dropped** — no atlas is loaded, so the multi-sprite merge and icon-name rewriting never happen |
| Glyphs (merge rule 3) | — | **dropped** — the `glyphs` template is unused |
| Id namespacing (merge rule 1) | `<layer.id>:<style-layer.id>` | faithful |
| Source substitution (merge rule 2) | style-layer `source` ignored | faithful |

¹ **The opacity fold.** MapLibre applies `*-opacity` to a layer's composited
output; deck.gl has one RGBA accessor, so opacity is folded into the alpha
channel per feature. Where two features in the *same* layer overlap, MapLibre
shows one translucent shape and this shows two stacked translucent shapes. The
same applies to the Layer Object's `opacity`.

### Sources

| Source type | Status |
| --- | --- |
| `geojson` (inline `data` and `href`) | supported |
| `flatgeobuf` | supported — but see friction #6 |
| `geoparquet` | supported (hyparquet; decodes WKB and native GEOMETRY itself, HTTP range reads). GeoArrow-encoded columns are skipped |
| `pmtiles` vector | supported — header read for zoom range, bounds and tile type; `source_layers` honoured |
| `pmtiles` raster | supported |
| `xyz` raster and `mvt` | supported, including `servers`, `bounds`, `min`/`max_tile_zoom`; `scheme: tms` approximated by flipping the row |
| `tilejson` | supported, vector and raster |
| `cog` | supported, **any CRS**, portrayed on the GPU; a portrayal the shader chain cannot reproduce exactly falls back to the CPU path, which is EPSG:4326/3857 only — see friction #7 |
| `ogc-tiles` | supported for `WebMercatorQuad` only — see friction #8 |
| `wms` | approximated — requests synthesised without reading GetCapabilities |
| `wmts` | supported with a `template` (rewritten to `{z}/{y}/{x}` and drawn through the `xyz` path, as an overlay or a basemap); **skipped** without one, which needs a GetCapabilities parse — see friction #9 |
| `maplibre-style` as basemap | supported |
| `maplibre-style` as an overlay | unsupported by this architecture |
| `source.alternates` | supported, including fall-through when the preferred delivery fails to open |

COG render parameters: `bidx`, `rescale`, `nodata`, `colormap_name`,
`colormap` and `resampling` are honoured. `expression` and `color_formula` are
**dropped** — see friction #7.

### Two COG renderers

A `cog` source is drawn by whichever of these can render the document's
portrayal hints *exactly*. The choice is made once, when the source opens, and
the reason is always a diagnostic.

**The GPU path (default).** `@developmentseed/deck.gl-geotiff`'s `COGLayer`
reads the file's own tiles at the overview level the camera asks for, and
`@developmentseed/deck.gl-raster` warps each one into Web Mercator with an
adaptive mesh. Portrayal is a chain of fragment-shader modules:

| step | module | from |
| --- | --- | --- |
| band selection | `CompositeBands` | `bidx` — one single-channel texture per band, mapped onto RGB |
| mask | `MaskTexture` | the file's own mask IFD |
| transparency | `FilterNoDataVal` | `nodata`, or `GDAL_NODATA` |
| stretch | `LinearRescale` | `rescale` |
| colour | `Colormap` or `BlackIsZero` | `colormap_name`, or plain grey |

`resampling` is not a step: it chooses the textures' magnification filter
(`nearest` for `nearest`, linear otherwise).

Values reach the shader through `*unorm` textures, so they arrive divided by
the dtype's full scale. `rescale` and `nodata` are converted the same way —
`rescale: [[0, 255]]` on a `uint16` band becomes `rescaleMin/Max` of
`0 .. 255/65535`. That is the whole reason a rescale change is a uniform
update and not a re-read.

**The CPU path (fallback).** `cog.ts` — `@loaders.gl/raster` reads a Web
Mercator window per tile and `colorize()` walks the pixels. It handles things
the shader chain cannot, and it is what runs when:

- the samples are signed or floating-point (only `*unorm` textures sample
  through the `sampler2D` the modules inject);
- `colormap` gives an explicit value → RGBA table, which is an exact integer
  lookup that a 256-texel ramp would round;
- no `rescale` is given for non-8-bit data, where the CPU default is a
  *per-tile* min/max stretch that no uniform can express;
- there is no WebGL2 context, or the GPU modules fail to load.

Its own limit is unchanged: `GeoTIFFRasterSource` refuses to reproject, so the
CPU path draws EPSG:4326 and EPSG:3857 only. A UTM COG that needs the CPU path
for one of the reasons above is still skipped.

`setCogGpuEnabled(false)` forces the CPU path for every `cog` source; the demo
exposes it as `cngCogGpu(false)` on `window`, which is how the two were
compared.

### What differs between them

Drawn side by side on an 8-bit EPSG:4326 COG with a `viridis` ramp, the colour
is identical — same `buildLut` ramp, same rescale arithmetic, same nodata
transparency — and the geometry is not:

- **Reprojection.** The GPU path meshes and warps, so the result is correct
  Web Mercator. The CPU path samples a latitude-linear grid and stretches it
  onto the tile, which it already reports as `approximated`; at world zoom the
  vertical error is plainly visible.
- **Interpolation.** The GPU path magnifies with a linear texture filter
  (nearest when `resampling: "nearest"`), so coastlines are smoother than the
  CPU path's per-pixel sampling.
- **Tiling.** `COGLayer` reads native tiles and overviews; the CPU path reads
  a WebMercatorQuad window per tile. Tile boundaries therefore fall in
  different places, and `resampling` no longer influences the *downsample*
  choice on the GPU path, only magnification.

**What the spike did not finish.** `renderTile` rebuilds uniforms on every
render and never refetches, so the shader chain is ready for a live `rescale`
edit. The plumbing above it is not: `applyMapDocument` re-resolves the source
when the document changes, which reopens the COG. Making a `rescale` edit a
uniform update end to end means diffing the source object, not the document.

### The `maplibre:` vendor extension

Because the basemap *is* a MapLibre map here, `maplibre:light`, `maplibre:sky`
and `maplibre:transition` apply in full, and so does
`maplibre:projection: globe` above about zoom 6. `maplibre:terrain` is applied
only to a document with no drawable overlay: deck.gl cannot drape, and a
raised basemap hides every overlay (friction #3).
`maplibre:paint-overrides` applies to vector layers (merged over paint, with
`*-opacity` replacing rather than compounding `opacity`) but is **dropped** for
raster layers, where only `opacity` reaches a `BitmapLayer`.

---

## The slot measurement

The spec asked for this specifically, and it is measurable rather than
arguable. Both modes, same document (`demo/maps/alternates.map.json`), two
layers differing only in `slot`:

| | interleaved | overlaid |
| --- | --- | --- |
| `<canvas>` elements in the DOM | **1** (`maplibregl-canvas`, shared WebGL2 context) | **2** (MapLibre's, plus deck.gl's own above it) |
| `slot: "below-labels"` (the spec default) | **honoured** — deck layers get `beforeId` = the label boundary, and basemap place labels draw over the overlay | **impossible** — every overlay covers every basemap label |
| `slot: "above-labels"` | honoured | indistinguishable from `below-labels` |
| Antialiasing | MapLibre's context has `antialias: false`; needs `lineAntialiasing` on layers or `canvasContextAttributes: {antialias: true}` on the map | deck.gl's own context, antialiased |

Screenshots of the same view in both modes show the difference plainly: in
overlaid mode the POI dots obscure "Zermatt", "Breuil-Cervinia" and
"Valtournenche"; in interleaved mode those labels draw on top.

**What this says about the spec.** `slot` is not best-effort in the way the
spec's Known-gaps section implies — it is *binary per architecture*. A client
that composites in its own canvas (which is the obvious thing for a non-MapLibre
renderer to do, and what most deck.gl applications already do) cannot honour
`below-labels` at any level of effort, and `below-labels` is the **default**.
So the spec's default is the value a whole class of conforming clients cannot
implement. Two options worth considering:

1. Make `above-labels` the default, so the fallback is the honest one and
   `below-labels` reads as an opt-in request;
2. Keep the default and state plainly that clients which cannot interleave MUST
   report it, so a reader knows the map is not as authored.

A third, better, option is the one the spec now reserves: a style-declared
label boundary rather than a first-labelled-symbol-layer heuristic. That
heuristic worked on every basemap tried here (OpenFreeMap Liberty and Positron,
MapLibre demotiles), but it is still a guess about someone else's stylesheet,
and a basemap that puts a labelled symbol layer early — a one-off `text-field`
on a shield layer, say — would silently push every overlay to the bottom of the
stack. This client interleaves, so the spec's MUST applies to it: a basemap
layer with the reserved id `cng:label-boundary` is preferred to the heuristic,
and it is located by id, never by index.

The report is owed only where there is something to lose: with no `basemap` in
the document there are no labels for `below-labels` to be below, so
`placementDiagnostics` returns nothing at all on a basemap-less map rather
than degrading `slot` on every overlay of a blank canvas.

---

## Spec friction list

Numbered, each with the spec line and what had to be decided.

**1. "MapLibre style JSON, unmodified" is a conformance claim with no
conformance level.** (README, opening; Style Object.) The spec says style is
MapLibre style JSON and stops. It does not say which parts a conforming client
must honour. This implementation honours expressions and most paint properties
and drops sprites, glyphs, patterns and renderer-state operators — and it is
still a conforming client by the letter of the spec, because nothing says
otherwise. *Decision:* implement as much as deck.gl permits and report the
rest. *Suggestion:* define a **required core profile** of the style spec
(paint constants, `get`, `match`, `step`, `interpolate`, `filter`,
`visibility`, zoom windows) and mark the remainder as "honour if you can". The
Layer Style profile is already the right shape for this; it constrains the
*envelope* but not the *vocabulary*.

**2. Zoom is a camera input to style values, and nothing in the spec warns
that this is the hard part.** (Style Object; `view.zoom`.) Every other
construct is a pure function of the feature. `["zoom"]` is a function of the
frame, and renderers that evaluate style on the CPU pay for it continuously.
*Decision:* detect zoom dependence at compile time and rebuild on a quantised
step. *Suggestion:* nothing normative is needed, but the Known-gaps section
should say that zoom-dependent style is the construct most likely to be
approximated outside MapLibre, so publishers can prefer `step` over
`interpolate` where stair-stepping is acceptable anyway.

**3. `maplibre:terrain` has no defined relationship to overlays.** (maplibre
extension, Terrain Object.) The extension says terrain has "its own elevation
source" and leaves it there. Measured here: deck.gl draws every overlay at
elevation 0 and cannot drape onto MapLibre's DEM mesh, so the raised basemap
occludes them. Over the Alps the mesh stands kilometres above sea level and at
the document's pitch of 65 **every overlay is hidden**. Looking straight down
they reappear, which is the tell: the overlays are drawn, just buried. No
overlay prop fixes it (depth test, billboarding, extensions) because the
positions themselves are at sea level. *Decision:* when deck.gl has anything
to draw, leave terrain off, draw the authored overlays over the authored
basemap, flat, and report `maplibre:terrain` as `approximated`. A document
with no drawable overlay gets the terrain in full. *Suggestion:* the extension
should state that terrain affects the basemap only and that overlay draping is
renderer-defined, otherwise a MapLibre-authored map silently loses its
overlays elsewhere. `maplibre:projection: globe` is milder: MapLibre's globe
agrees with the overlay's Web Mercator camera from about zoom 6 up, and only
drifts below that.

**4. `slot` is binary, not best-effort.** See
[the slot measurement](#the-slot-measurement). The Known-gaps entry frames the
problem as the heuristic for *finding* the boundary; the sharper problem is
that a whole class of renderers has no boundary to find.

**5. `alternates` has no cost model, so "serves it better" is unconstrained.**
(Source Object → Alternate deliveries.) The rule is "use the first delivery
they support; a client MAY instead pick a later supported entry that serves it
better". This client takes a tiled alternate over a whole-file canonical
source, because in a browser a whole-file read blocks until parsed and a tiled
one streams. That is a defensible reading, and a publisher cannot predict it:
the author ordered their preferences and the client reordered them on grounds
the document cannot see. *Decision:* implement a static support score, prefer
tiled, and report every choice. *Suggestion:* either drop the MAY (first
supported wins, full stop) and let publishers order deliveries for the common
client, or let a delivery *declare* what it is good for — `streaming: true`, a
size, a zoom range — so the client's reordering is grounded in the document
rather than in its own taste. The second is more useful, and it is the same
field the "no size or cost hint" gap already asks for. **These two gaps are one
gap.** A size hint on `alternates` entries resolves both.

Related: the spec says alternates "MUST deliver the same data… the same
source-layer names, so the Layer's `style` and `source_layers` apply to
whichever delivery is used". This client keys style binding on the *chosen*
delivery, not the canonical one, which matters because an alternate can flip a
layer between data and imagery (a `cog` with an `xyz` raster alternate is a
data-less layer either way, but a `geoparquet` with a `pmtiles` alternate gains
a `source_layers` field it did not have). Worth a sentence: `data_type` and
`source_layers` are read from the delivery actually used.

**6. There is no way to ask a file source for less than all of it.**
(Known gaps: "no size or cost hint".) This is worse in practice than the gap
says. `flatgeobuf@4.8`'s remote reader **requires** a `rect`, so a client must
invent one; the only candidate in the document is the Layer Object's `bbox`,
which is the layer's full extent, so the spatial index — the entire reason to
publish FlatGeobuf rather than GeoJSON — buys this client nothing. GeoParquet
is the same: hyparquet can push down row-group filters, and the document
provides no predicate to push. *Decision:* read the whole thing and report how
many features that was. *Suggestion:* alongside a size hint, consider whether a
client is *permitted* to read a sub-extent of a file source (viewport-driven),
because today the document reads as "this layer is this file" and a
viewport-driven reader is quietly ignoring the document's framing.

**7. `cog` render parameters import an undefined vocabulary.** (Source Object;
Rendering COGs.) The render extension's `colormap_name` names ramps without
defining them — `"viridis"` means whatever matplotlib means, which is a Python
dependency a browser client does not have. This implementation ships
hand-sampled approximations of ten common names and substitutes viridis for
anything else, with a diagnostic. `expression` and `color_formula` are worse:
they are rio-tiler operator languages with no normative grammar, so
implementing them means reimplementing rio-tiler. *Decision:* honour `bidx`,
`rescale`, `nodata`, `colormap`, `colormap_name` and `resampling`; drop
`expression` and `color_formula` loudly. *Suggestion:* the Known-gaps entry
already contemplates "a required core subset plus optional hints" — this is the
evidence for it. The required subset should be exactly the six that are
expressible as pixel math, and `colormap_name` should either carry a registry
of definitions or be demoted below the explicit `colormap` object, which is
unambiguous.

Also: a COG's CRS is not in the document, and reprojection is not free. The
GPU path now reprojects any CRS the file declares, so the UTM scenes that are
most of the world's COGs do draw — but only because this client took on a
mesh-based reprojector and a worker-based GeoTIFF reader to do it. The CPU
fallback still refuses, and a client that reasonably decides not to carry that
machinery is in the same position as before: it must fetch 16 KB of header to
learn it cannot draw the layer. A `proj:code`-style hint on `cog` sources would
let any client decide before the round trip, and would also let a document say
which of its alternates is the already-reprojected one.

**8. `ogc-tiles` said "its JSON carries the URL template" without saying
where.** (Source Object.) OGC API — Tiles puts the template on a link, and 0.1.0
did not name the relation; this implementation guessed `rel: "item"` by
inspection. *Resolved in the spec*, which now requires the **templated `item`
link** — the first `item` link whose href carries
`{tileMatrix}`/`{tileRow}`/`{tileCol}` or the XYZ spelling — and forbids
guessing a path from `href`. So the relation picks the candidates and the
placeholders pick among them, and a tileset listing only untemplated `item`
links is reported `skipped` rather than drawn from a synthesised URL. The
`{tileMatrix}`→`{z}` rewrite is only valid because the matrix set is
WebMercatorQuad and its matrix identifiers are the zoom levels; the spec now
says so too, and allows a client without a real tile-matrix-set implementation
to skip any other `tile_matrix_set` naming it, which is what this client does.

**9. `wmts` is the one source type that breaks the spec's opening promise.**
(README opening: "resolvable from the document alone… no capabilities
document, and no second specification to implement"; Source Object → `wmts`.)
A `wmts` source gives a layer name, a style and a matrix set but no URL
template, so a client must fetch and parse WMTS GetCapabilities XML. That is
precisely a capabilities document and a second specification. *Resolved in the
spec by `template`*, a RESTful tile URL template that makes the capabilities
fetch unnecessary: this client uses it where present — mapping
`{TileMatrix}`/`{TileRow}`/`{TileCol}` onto `{z}`/`{y}`/`{x}` and filling any
other placeholder from `dimensions`, `style` and `tile_matrix_set` — and
reports the layer `skipped` where it is absent, which is what the spec
requires of a client that will not parse capabilities. `wms` has the same shape but is salvageable,
because a GetMap URL can be synthesised from defaults — which this client does,
while reporting that the server may refuse the CRS, format or dimensions it
guessed.

**10. `style` is forbidden on imagery sources, which leaves raster layers with
no styling and `maplibre:paint-overrides` doing the spec's job.** (Layer
Object → `style`.) The extension README is explicit that `paint-overrides`
exists because the core forbids `style` on imagery. That makes a core-level
need — "draw this raster with nearest-neighbour resampling at 60% contrast" —
reachable only through a vendor extension, so a document that merely wants its
raster to look right is no longer a core document. *Decision:* implement the
override and drop it for rasters anyway, since `BitmapLayer` has no equivalent.
*Suggestion:* a small, renderer-neutral `raster` object on the Layer (opacity,
resampling, contrast, brightness, saturation, hue-rotate) would be a better
home than either `style` or a vendor prefix, and it is the raster counterpart
of what `cog` render parameters already are for file rasters.

**11. Two unrelated things are called `thumbnail`.** (Map Object `thumbnail`;
Link Object `rel: "thumbnail"`.) The Map Object field is new and the Link
Object table still lists a `thumbnail` relation, with a parenthetical in the
`links` row saying previews go in the field. Having both spellings live is a
small trap for crawlers. Also worth noting: `thumbnail` is a URL that is *not*
under an `href` key, so a client that absolutises references by walking `href`
keys — the obvious implementation — silently leaves a relative thumbnail
broken. This one bit here, and the fix is one line; a sentence in General rules
naming `thumbnail` alongside the other relative references would save everyone
that bug. *Decision:* absolutise `thumbnail` explicitly, skip `data:` URIs, and
expose it on the handle without rendering it.

**12. Legends cannot be derived, which is the argument for authoring them —
and the spec should say so.** (Legend Object: "Clients MAY additionally derive
entries from styles".) This implementation includes a derived-legend function,
and it can only reach the constant case: a `match` on a category has the
categories but no labels, an `interpolate` has stops but no unit, and a
`filter` is invisible to a legend entirely. So "MAY derive" in practice means
"MAY produce a legend that is less informative than no legend". *Decision:*
derive only where every relevant paint property is constant. *Suggestion:* keep
the field authored-only in spirit and say plainly that derivation cannot
recover labels — it strengthens the case for the standalone legends mini-spec
rather than weakening it. The new `field` member is a good step; a `values`
member on an entry (which data values this entry covers) would let a client
wire legend clicks to filtering, which is the thing people actually want.

**13. `popup.attributes` has no way to say "whatever the data has".**
(Popup Object.) The field is a required list of property names in order. With
vector tiles the available properties vary by tile and by zoom, and in the
Overture sample one of them is literally named `round(confidence, 2)`. A reader
clicking a feature with none of the named attributes gets an empty popup.
*Decision:* show every named attribute, marking absent ones. *Suggestion:* allow
`attributes: "*"` or make the field optional, meaning "show what is there" —
which is what a default portrayal already implies elsewhere in the spec.

**14. `extent.maxzoom` is inclusive, a Layer's `maxzoom` is exclusive, and a
`cog`'s `max_tile_zoom` is inclusive again.** (Extent Object; Layer Object;
`xyz` source.) Each choice is individually justified in the text — they match
MapLibre's map option, MapLibre's style-layer semantics, and tile availability
respectively — and together they are three different conventions for the word
`maxzoom` in one document. *Decision:* implement each as written, with the
rule in a comment at each site, and a test per site. *Suggestion:* no change to
the semantics, but a short table in the spec listing every zoom field and its
inclusivity would stop implementers getting one of the three wrong, which is a
bug that only appears at exactly one zoom level.

**15. The default portrayal is unspecified.** (Style Object: "If no `style` is
given for a data source, clients use a default portrayal".) Two conforming
clients will render the same style-less layer in different colours, which
undercuts the spec's portability goal for exactly the documents most likely to
be machine-generated. *Resolved in the spec* by
`examples/default-portrayal.style.json`, a normative Layer Style profile
document: this client transcribes its four layers literally (fill, polygon
outline, line, circle, each filtered on geometry type) and runs them through
the same translator as an authored style, so the default path is tested by the
same tests as the authored path. A *tiled* vector source with no `style` and no
`source_layers` has nothing to default to and is reported `skipped`; with
`source_layers`, the portrayal is applied once per named layer.

---

## Repository layout

```
src/
  index.ts              applyMapDocument — the rendering algorithm, steps 1-5
  types.ts              the spec as TypeScript
  document.ts           loading, relative refs, the style patch rule, groups, default view
  basemap.ts            step 1: basemap style + label boundary + maplibre: extension
  layers.ts             deck.gl layer instantiation (the only file that imports deck.gl)
  legend.ts             Legend Object rendering and style-derived legends
  style/
    expressions.ts      the MapLibre expression evaluator
    translate.ts        style layer -> deck.gl props  (the core deliverable)
    color.ts            CSS colour -> [r,g,b,a]
    defaults.ts         default portrayal
  sources/
    index.ts            source dispatch + alternates fall-through
    alternates.ts       delivery choice
    features.ts         geojson / flatgeobuf / geoparquet
    tiles.ts            pmtiles / xyz / tilejson / ogc-tiles / wms / wmts
    cog.ts              client-side COG, CPU colorize (the fallback)
    cog-gpu.ts          client-side COG on the GPU (the default)
    colormaps.ts        colormap_name ramps
test/                   202 tests, no WebGL needed
demo/                   the demo page and its map documents
```

`src/style/` and `src/document.ts` import nothing from deck.gl, which is why
the translation can be tested in Node.

## Licence

Apache-2.0.
