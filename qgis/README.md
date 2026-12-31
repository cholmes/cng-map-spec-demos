# Cloud-Native Map for QGIS

A QGIS plugin that opens a
[Cloud-Native Map](https://github.com/cholmes/cng-map-spec) document
(`.map.json`) as QGIS project state, and writes a QGIS project back out as
one. It is a conformance experiment as much as a tool: every step that loses
something is written to a per-layer report, so the gap between the document
and what QGIS can hold is visible rather than silent.

## Install

Copy or symlink `qgis_cng_map/` into your QGIS plugin folder, then enable
**Cloud-Native Map** in the plugin manager.

```bash
ln -s "$PWD/qgis_cng_map" \
  "$HOME/Library/Application Support/QGIS/QGIS3/profiles/default/python/plugins/qgis_cng_map"
```

`Web ▸ Cloud-Native Map ▸ Open Map Document…` opens the window: paste a URL,
or pick a file. `Export Map Document…` writes the current project out.

## What opens

| Source `type`    | QGIS layer | Notes |
| ---------------- | ---------- | ----- |
| `xyz`            | XYZ raster layer, or a vector tile layer when `format` is `mvt` | `scheme: tms` and `servers` are not supported |
| `wms`            | WMS raster layer | `dimensions` and `transparent` are ignored |
| `wmts`           | WMTS raster layer | QGIS needs a GetCapabilities URL; the plugin derives one from `href` |
| `cog`            | GDAL raster over `/vsicurl` | `bidx`, `rescale`, `nodata` and `colormap_name` are applied |
| `geojson`        | OGR vector layer, including inline `data` | |
| `flatgeobuf`     | OGR vector layer over `/vsicurl` | |
| `geoparquet`     | OGR vector layer over `/vsicurl` | needs a GDAL with the Parquet driver; the plugin says so when it is missing |
| `tilejson`       | XYZ layer built from the TileJSON `tiles` template | |
| `ogc-tiles`      | XYZ layer built from the tileset's `item` link | WebMercatorQuad-like tile matrix sets only; QGIS has no OGC API — Tiles provider |
| `pmtiles`        | raster: GDAL's PMTiles driver. vector: OGR features | QGIS has no PMTiles vector **tile** provider, so a vector archive loses tiled drawing |
| `maplibre-style` | one vector tile or raster layer per tiled source, styled with `QgsMapBoxGlStyleConverter` | works against OpenFreeMap Liberty and the Portolan basemap styles |

An unknown source type skips its layer and reports it; the rest of the map
still opens, as the spec requires.

## Alternate deliveries

A source may list `alternates`: other deliveries of the same data, in the
author's order of preference. The plugin grades every delivery — native,
degraded, or unsupported — and draws the first native one, which is how a
vector PMTiles archive with an `xyz` (`format: mvt`) alternate gets proper
tiled rendering instead of GDAL's non-tiled fallback. It draws exactly one
delivery, and the report names which, whenever it is not the canonical
source. What counts as degraded in QGIS:

- `pmtiles` whose `data_type` is not `raster` (no PMTiles vector tile
  provider), and
- `xyz` with `scheme: tms` (QGIS reads XYZ only, so TMS tiles come out
  flipped).

**Discovery.** When no delivery in the document reads well, the plugin asks
`tiles.portolan-sdi.org` whether it serves the same archive, which the spec
sanctions as out-of-band discovery. The service's `/lookup/{prefix}.json`
shard — the first two hex characters of the SHA-256 of the URL as the
publisher wrote it — joins an archive URL to the tileset IDs it serves; a hit
becomes an `xyz` `.mvt` delivery (or a raster preset's `.png` route), with
the zoom range read from the tileset's TileJSON. One small request per URL
spelling, cached for the session, and every failure is swallowed: a map loads
the same with the service unreachable. A discovered delivery is reported as
discovered, and an export writes it into `alternates`, so the next client
skips the lookup. Pass `service=False` to `open_document` to switch the
lookup off.

GeoParquet is left alone: it counts as native even though a remote file is
read whole, because tiles of the same data are not the same features.

## What the document's other fields become

| Map document | QGIS | What is lost |
| ------------ | ---- | ------------ |
| `layers` order | layer tree, bottom entry first | nothing |
| `groups` | layer tree group, nested through `parent` | `visibility_mode: exclusive` becomes a mutually exclusive group; a group whose members are not contiguous in `layers` cannot keep both its render order and its switcher order |
| `visible` | the node's checkbox | nothing; the exclusive-group rule (last visible member wins) is applied first |
| `minzoom` / `maxzoom` | scale-based visibility | the conversion is `scale = 156543.03392 × cos(lat) / 2^zoom / 0.00028`, evaluated once at `view.center` latitude. QGIS compares scales, so the boundary drifts as the canvas moves north or south, and the spec's half-open bounds (`>= minzoom`, `< maxzoom`) cannot be expressed |
| `opacity` | layer opacity | the spec multiplies named paint properties; QGIS multiplies the whole layer |
| `view` | canvas extent, or centre and scale | a `bbox` view is fitted to the canvas and wins over `center`+`zoom` when both are present, per the spec; `bearing` becomes canvas rotation and `pitch` has no 2D equivalent. The canvas has no box, so an export writes its centre and zoom and says the authored box was dropped |
| `extent.bbox` | the project's preset full extent | nothing |
| `extent.zoom_range` | — | QGIS has no navigation limit; the report says so, and the export writes the range back (the 0.1.0 `minzoom`/`maxzoom` spelling is read as a legacy alias, never written) |
| `slot` | — | QGIS has no basemap label boundary, so every overlay draws above the whole basemap. `below-labels` (the default) is the one QGIS cannot honour: each affected layer is reported `approximated`, and only where the document has a basemap to be below |
| `tooltip` | a map tip | the user turns map tips on in the View menu; a map tip shows on hover, so it is the natural vehicle |
| `popup` | a map tip, when the layer has no `tooltip` | QGIS Identify is the click path and shows every attribute; legacy `trigger: "hover"` reads as a tooltip. Both objects are written back unchanged |
| `highlight` | — | QGIS has no per-layer hover highlight; the layer is reported `approximated` and the field is written back unchanged |
| `interaction` | — | QGIS is not an embedded viewer; kept and written back unchanged |
| `style_spec` | — | kept and written back unchanged |
| `source.auth` | a note in the report | QGIS holds credentials its own way; the hint names the scheme so the reader knows what to supply. A source URL carrying credential-shaped query parameters (`token`, `api_key`, `sig`, …) is warned about on open and on save |
| `source.crs` | rides along in the kept Source Object | the file's own header is what QGIS reads |
| `local` source | GDAL/OGR layer from the file beside the document | missing file fails with the file's name; a **working** export writes `local` sources, a **published** export (checkbox) leaves those layers out |
| `legend` | — | QGIS builds its legend from symbology and renders no authored one, map-level or per-layer. Each is reported once and written back unchanged |
| `attribution` | layer attribution | nothing |
| `provenance` | — | nothing in QGIS shows it; it rides along in a custom property and is written back unchanged |
| `thumbnail` | a project entry | nothing renders it, and the export does **not** write it back: it pictures the map before the export, and the spec forbids carrying a parent's thumbnail over as the fork's own |
| `source.alternates` | the delivery QGIS draws best | the entries not drawn are kept and written back; a discovered delivery is added on export; an entry declaring `purpose: lower-fidelity` or `rendered` yields to an equally readable one |
| `projection` | the project CRS | zoom fields stay WebMercatorQuad zooms whatever the projection |
| `id`, `description`, `attribution`, `license`, `created`, `keywords`, `links`, `extensions` | a project entry (`description` becomes the project abstract) | QGIS has no state for any of them, so they ride along and are written back byte for byte; the export says so per class of field |

Every per-layer outcome uses the spec's own closed vocabulary — `loading`,
`loaded`, `approximated`, `hidden`, `hidden-by-group`, `skipped`, `failed` —
so one broken map opened here and in another client is described the same
way. A layer an exclusive group hides names the member that took the slot. A
`local` source whose file is not on this machine is `skipped` with the file's
name, not `failed`: one is a fact about this machine, the other about a
server.

## Style conversion, honestly

QGIS draws **one renderer per layer**, and a MapLibre style is a list of
layers. For a **vector tile** layer the plugin hands the whole list to QGIS's
own `QgsMapBoxGlStyleConverter`, which keeps far more. For a **file** layer
(GeoJSON, FlatGeobuf, GeoParquet) the plugin converts the first drawable
style layer itself:

| MapLibre | QGIS |
| -------- | ---- |
| `circle` with constant paint | simple marker, sized in pixels (`circle-radius` is a radius, a QGIS marker size is a width) |
| `line` with constant paint | simple line, `line-dasharray` as a custom dash |
| `fill` with constant paint | simple fill with its outline |
| `["match", ["get", p], …]` on the colour | categorised renderer, the match default as the fallback class |
| `["step", ["get", p], …]` on the colour | graduated renderer (the input may be wrapped in `to-number` or `coalesce`) |
| `["interpolate", …]` | the first output, with a note |
| any other expression | a constant, with a note |
| `filter` (`==`, `!=`, `<`, `>`, `<=`, `>=`, `in`, `has`, `all`, `any`, `!`) | the layer's subset string |
| `text-field` | simple labelling on that field |
| the other style layers | dropped, each named in the report |

**A colour read from a feature property is written by the plugin, not by
QGIS.** `QgsMapBoxGlStyleConverter` cannot drive one: an `interpolate` over a
property leaves a transparent symbol with no data-defined colour, and a
`step` or `match` over one leaves a `CASE` whose colour literals are empty.
Either way the vector tile layer draws nothing, with no warning. The document
says what the colour is, so the plugin writes the QGIS expression itself —
`color_mix_rgb` between the stops for an `interpolate`, a `CASE` for a `step`
or a `match` — and replaces whatever the converter left. A non-linear
interpolation is drawn linearly, and the report says so.

The property is read through the casts and the `coalesce` a document wraps
its input in: `["step", ["coalesce", ["to-number", ["get", p]], 0], …]` keys
on `p`. A `coalesce` also says what a feature missing the property reads as,
which the plugin's own expression supplies; a QGIS renderer classes the
property itself and has nowhere to put it, so there the report says such a
feature falls in no class and is not drawn.

**A referenced stylesheet stays referenced.** When a layer carries
`style.href`, the export writes the href back and the converted symbology as
its *patch*, keyed on the id of the style layer the renderer was read from —
so a cataloged layer goes on tracking its catalog instead of having the
publisher's stylesheet inlined and thrown away. Inline layers patch a
referenced style as an [RFC 7396](https://www.rfc-editor.org/rfc/rfc7396)
JSON Merge Patch per layer id: properties merge, a `null` member deletes, and
an override naming an id the referenced style lacks is ignored rather than
appended.

**A feature source with no style draws the spec's normative default
portrayal** — the fill, outline, line and circle layers of
`examples/default-portrayal.style.json`, vendored — rather than whatever
QGIS picks at random. A tiled vector source with no style and no
`source_layers` has nothing to key a default to; the report says so.
`source_layers` is authoritative where it is given: binding is restricted to
it, for a vector tile layer as well as a file layer, and the report names how
many of the stylesheet's layers that left unbound.

## Export

`Export Map Document…` writes the project (or, with a group selected, that
group) as a document. A layer the plugin itself opened carries its Source
Object in a custom property, so it round-trips with every type-specific
field. Other layers are read from their QGIS URI: XYZ, WMS, WMTS, and
`/vsicurl` COG, GeoJSON, FlatGeobuf and GeoParquet paths are recognised.

A layer that reads a **local file** is left out with a warning, per the
spec's known-gaps rule. Simple symbology becomes inline MapLibre style
layers; anything else is written without a style and named in the notes.

The export **declares what it dropped and what it carried**, as the spec's
exporter conformance requires: one note per class of field, in terms the user
can act on. Fields QGIS held no state for are the spec's **carried** case,
distinct from dropped — written back exactly as the document gave them, with
a note saying so rather than claiming QGIS showed them.

A project opened from a URL and exported again is the spec's **fork** of that
document: the export writes a `derived_from` link to the parent (never
duplicating one already there), and does not keep the parent's `self` link as
the new document's own canonical URL. See
[docs/spec-feedback.md](docs/spec-feedback.md).

## Development

```bash
uv sync
uv run pytest            # the stdlib core: documents, zooms, styles, export
ruff check . && ruff format --check .
scripts/qgis-python.sh scripts/smoke_qgis.py          # inside QGIS, no window
scripts/qgis-python.sh scripts/smoke_qgis.py --network
```

`qgis_cng_map/core` holds the document, zoom, style and export logic and
imports neither `qgis`, `PyQt` nor `osgeo`; import-linter enforces that, so
the test suite runs outside QGIS. `qgis_io` holds the QGIS-facing code and
`gui` the one window. The smoke script builds a document over files it writes
with GDAL (GeoJSON, FlatGeobuf, GeoParquet, PMTiles, COG), opens it into a
real `QgsProject`, prints the report, and exports it back.

`scripts/qgis-python.sh` finds the QGIS app bundle on macOS; set
`QGIS_PYTHON` to a Python that already has PyQGIS elsewhere.
