# cng-map-remix

A remixable gallery of [Cloud-Native Map](https://github.com/cholmes/cng-map-spec)
documents. Open a map, change it, fork it, share the result — the map **is**
the artifact: one JSON file that points straight at cloud-native data.

This is the main client for the spec. It was written clean-room, from the spec
text alone — no other implementation was read while building it — so that every
place two readings diverge shows up as a spec bug rather than as a shared
assumption. That list is a deliverable in its own right: see
[Spec feedback](#spec-feedback) below. The methodology is provenance, not
marketing: none of it appears in the app's own copy.

```
npm install
npm run dev         # http://localhost:5174
npm run build
npm run typecheck
npm test            # 123 tests over packages/map-doc
```

## Layout

| Path | What it is |
| --- | --- |
| `packages/map-doc` | The spec, as a library: parse/validate, the rendering algorithm (slots, style merge, exclusive groups, zoom ranges), fork/absolutize/lineage, STAC Item export, Layer ↔ `LayerSpec` conversion, the tile-service lookup, local-file registry, basemap catalogue. No DOM, no MapLibre — shaped like a future `@cngeo` package. |
| `apps/remix` | The Vite app: gallery, map view, layer panel, style editor, basemap picker, catalog import, add-by-URL, drag-and-drop, share. |

## What came from `@cngeo`, and what this app had to write

Consumed from npm (`@cngeo/spec`, `@cngeo/maplibre`, `@cngeo/stac`,
`@cngeo/geocoder-core`, all 0.5.0):

- `LayerManager` — the ordered stack, `beforeId` anchoring, visibility,
  opacity, attribution, the shared deck.gl overlay. This app drives it
  headlessly; its panel control is not mounted.
- The `cog` renderer (deck.gl-raster, GPU reprojection from UTM) and
  `planStyle`/`opacityPaint` from the style-plan helpers.
- `layersFromCollection` and `CatalogIndex` from `@cngeo/stac` for reading a
  STAC collection's assets.
- `GeocoderControl` + `Geocoder` for find-a-place.

Written here because the packages do not cover it:

- **A renderer for the Cloud-Native Map Layer Object** (`apps/remix/src/renderer.ts`).
  `registerLayerRenderer` accepts any kind string, but `LayerManager.add()`
  refuses a spec whose `kind` is not in `@cngeo/spec`'s frozen
  `RENDERABLE_KINDS`, so a client cannot add a kind of its own — only replace a
  built-in. This app replaces `geojson` (the one kind whose validation accepts a
  source with no URL) and carries the real Layer Object in `source.cng`.
- **Two slots on one map.** `LayerManager` has one anchor; the spec has
  `below-labels` and `above-labels`. The engine inserts a sentinel symbol layer
  (`cngmap-label-boundary`) at the computed label boundary and runs two
  managers, one anchored to the sentinel and one at the end.
- **The spec's label boundary.** The spec says *first symbol layer with a
  `text-field`*; `LayerManager`'s default anchor is the first symbol layer with
  no `text-field` test, which lands above shield and icon layers.
- **The style merge** (`packages/map-doc/src/style.ts`): the `href` + `layers`
  patch rule, id namespacing, source substitution, zoom-range intersection,
  sprite/glyph merging. `@cngeo`'s `planStyle` *throws* when a stylesheet has no
  `sources` — which is exactly the spec's recommended Layer Style profile, and
  exactly what `tiles.portolan-sdi.org` serves.
- **Readers for GeoParquet, FlatGeobuf, WMS, WMTS, OGC API — Tiles and raster
  PMTiles**, none of which has a `LayerSpec` kind, plus a full 2D/3D WKB+EWKB
  decoder (`@cngeo/spec`'s handles Polygon and MultiPolygon only).
- The whole UI: panel, style editor, basemap picker, catalog browser, gallery.

## Pictures, alternates, and per-layer status

Three things the library carries that are worth calling out:

- **`thumbnail`** — `packages/map-doc/src/thumbnail.ts` turns the live MapLibre
  canvas into a 320×200 WebP (falling back to JPEG) under 60 kB, which the app
  writes into `doc.thumbnail` on save and on fork. The four bundled samples ship
  with captured pictures in `apps/remix/src/sample-thumbnails.ts`; regenerate one
  by opening it and calling `await window.cngCaptureThumbnail()` in the console.
  MapLibre needs `canvasContextAttributes.preserveDrawingBuffer` for this, which
  costs a few MB of GPU memory and no measurable frame rate.
- **`source.alternates`** — `packages/map-doc/src/delivery.ts` walks the
  canonical source then its alternates, scores each by how well this client can
  draw it, and renders exactly one. The tile-service lookup now *adds* an
  alternate instead of rewriting the source, so the document keeps pointing at
  the archive it came from.
- **Per-layer status** — `packages/map-doc/src/status.ts` holds a closed
  vocabulary (`loading`, `loaded`, `approximated`, `hidden`, `hidden-by-group`,
  `skipped`, `failed`) and writes the sentence the panel shows, so no reason
  string is invented in the UI. It is also where a knocked-out group member
  learns to name the member that is showing, and where a raw `Failed to fetch`
  becomes a CORS explanation.

## Two deliveries of one layer: the tile service

When a layer is added from a catalog, the app asks
`https://tiles.portolan-sdi.org/index.json` (once, cached) whether that
catalog is served there, and prefers the tile service's TileJSON/XYZ endpoint
over range-reading the archive. `provenance` keeps pointing at the STAC
collection, so the map still says where the data came from.

This matters twice over:

1. It is faster, and it is what the publisher wants readers to hit.
2. It makes collections addable that no browser can draw directly. The AGEA
   orthophoto mosaic of Italy is a **Zarr** store — there is no client-side
   reader for it in this stack — but the tile service renders it to raster
   tiles under `rasters[].presets`, so after substituting `{preset}` it becomes
   an ordinary `tilejson` raster layer. A card that looks like "nothing
   drawable" must check the tile service before giving up.

**The spec has no way to say this.** A Layer has exactly one `source`, so a
document can record *either* the archive *or* the tile endpoint, never both
with the relationship between them. A reader that gets the tile URL has lost
the pointer to the bytes; a reader that gets the archive has lost the fast
path. See finding 1 below.

(Also, raster `bounds` in the tile service index can be in projected metres —
AGEA's are Web Mercator — so the app sniffs for that and converts.)

## Spec feedback

Every place the spec text left this implementation guessing. Numbered for
reference; the quoted phrases are from `README.md` of `cng-map-spec` at the
commit this was built against (`35f666c`).

1. **No "same layer, two deliveries".** A Layer has one `source`. There is no
   way to say "these bytes, and also this tile service that serves them", so a
   client must choose, and a fork loses whichever the forker did not pick. The
   STAC side has this (assets with roles); the map side does not.
2. **Relative references *inside* a referenced stylesheet are unspecified.**
   The spec says references in the *document* resolve against the document, but
   a stylesheet at `style.href` can carry its own `sprite`, `glyphs` and even
   `pmtiles://../x.pmtiles`. This app resolves them against the stylesheet URL;
   another client could resolve them against the document and get a different
   map.
3. **"All style layers that can draw the data apply."** For a single feature
   set with no `source_layers`, "can draw" is not decidable from the document:
   a `fill` layer cannot draw points, but the document never says the data is
   points. This app loads the data first and then filters, which means the
   answer depends on the file, not the document.
4. **`maplibre-style` as an overlay has no defined semantics.** The spec lists
   it as a source type, but a whole stylesheet has its own sources, its own
   label layers and its own ordering — does it get a slot? Does its own
   background layer apply? This app drops `background` and slots the rest.
5. **Sprite ids collide.** The multi-sprite rule makes `layer.id` the sprite id,
   and MapLibre separates sprite id from icon name with `:` — so a layer id
   containing `:` (which nothing forbids) produces an unresolvable icon name.
6. **The basemap's own sprite has no defined fate.** Once a layer stylesheet
   contributes a named sprite, MapLibre requires *every* sprite to be named,
   including the basemap's. The spec does not say what the basemap's sprite is
   called. This app reserves `default`, which is a guess.
7. **The JSON Schema does not encode the prose.** "An `xyz` source with no
   `format` is raster" is prose only, so the schema accepts `style` on a raster
   `xyz` source — a document can be schema-valid and meaningless.
8. **Tile availability vs display range.** For a raster layer there is one pair
   of zoom fields, but a tile set has a zoom range it *has* tiles for and a
   range the author wants it *shown* at. Overloading `minzoom`/`maxzoom` means
   one of them cannot be expressed.
9. **WMTS tile-matrix ids are assumed to be zoom numbers.** The spec's `wmts`
   source has `tile_matrix_set` but no way to learn that a set's matrix ids are
   `EPSG:3857:7` rather than `7`. This app assumes the plain number and tells
   the user to probe the capabilities when that fails.
10. **Glyph and sprite merging forces eager prefetching.** MapLibre only accepts
    `glyphs` and `sprite` at style creation, and the merge rules are
    document-wide, so a client must fetch *every* layer's stylesheet before it
    can draw *anything*. One slow stylesheet blocks the whole map. A hint in
    the Layer (`style.glyphs`, `style.sprite`) would let a client skip the
    round trip.
11. **No size hint.** Acknowledged in Known gaps, and it bites immediately:
    with no `file:size`, a client cannot tell a 3 MB FlatGeobuf from a 3 GB one
    before fetching it. This app imposes a 50,000-feature ceiling and says so.
12. **Lineage is URL-only.** `derived_from` is a Link, so a map with no URL of
    its own cannot be forked *with* lineage — which is the normal case for a
    map you just made in a browser. The app has to tell the user their fork
    recorded nothing.
13. **`popup.attributes` with no fallback.** When none of the named attributes
    exist on the clicked feature (a real occurrence: field names drift between
    releases), the correct behaviour is an empty popup. The spec could say
    whether a client may fall back to showing what *is* there.
14. **COG `render` parameters are hints that a self-drawing client cannot
    honour.** `rescale`, `colormap_name` and `bidx` are meaningful to a raster
    *tiler*. A client that reads the COG itself — which the spec encourages —
    has no use for them, so a single-band COG that needs a colour ramp renders
    as nothing at all, with no error. The spec should either require a client
    to apply them or mark such sources as needing a server.
15. **`@cngeo`/LayerSpec gaps** (not the map spec, but they shape any client
    built on these packages): no kinds for geoparquet, flatgeobuf, wms, wmts,
    raster PMTiles or vector TileJSON; `validateLayerSpec` rejects any source
    whose href is not http(s), so a dropped local file cannot be a LayerSpec at
    all; `validateLayerSpec` `structuredClone`s `source`, so a payload cannot
    carry a callback (this app keeps a key-indexed registry instead, the same
    shape as the iceberg renderer's); and `planStyle` rejects the spec's own
    recommended Layer Style profile.
16. **Local files are outside the model** (acknowledged in Known gaps). This app
    marks them `local: true` with an opaque `ref`, inlines GeoJSON on export,
    and warns that everything else is dropped — but two clients will not agree
    on any of that.

17. **`thumbnail` has no dimensions, aspect ratio or media type.** A client
    that wants a card of a fixed shape cannot tell whether the picture it was
    given is 320×200 or 2000×2000 without fetching and decoding it, and a
    document-relative URL gives no hint either. The "SHOULD stay tens of
    kilobytes" guidance is good, but a `thumbnail_size` or a reuse of STAC's
    asset fields would let a gallery lay out before the bytes arrive.
18. **"Editors that save SHOULD refresh it" fights with fork lineage.** A fork
    inherits `thumbnail` from its parent, so until the fork is saved its card
    shows the parent's picture — which is either a feature (you recognise what
    you forked) or a lie (it shows layers you removed). The spec should say
    which.
19. **`alternates` cannot say *why* an alternate exists.** The entries are
    ordered by author preference, but nothing distinguishes "faster", "the only
    one this environment can read", or "lower fidelity". This client scores
    alternates by source type, which is a guess about intent; a `role` or
    `note` field would let the author say it.
20. **"MUST deliver the same data" is unenforceable and sometimes false.** The
    AGEA case is a Zarr store served as raster tiles: the tiles are a rendering
    of the data, not the data. Either that is a non-conforming alternate (and
    the most useful real case is excluded) or `alternates` needs to admit
    rendered deliveries explicitly, with `data_type` carrying the difference.
21. **Nothing in the spec describes layer status.** Every client invents its own
    words for "hidden because its group gave the slot to another layer" versus
    "the server said 404". A small closed vocabulary (this client uses
    `loading`/`loaded`/`approximated`/`hidden`/`hidden-by-group`/`skipped`/
    `failed`) would make two clients describe the same broken map the same way,
    and would give `alternates` somewhere to report that it fell back.

## Notes

- Bundled samples use real, key-free, CORS-open URLs, each verified with
  `curl -sI`.
- Maps you save live in `localStorage`; nothing is uploaded. The `#doc=` share
  link carries the gzipped document in the URL itself.
- `window.cngMap` is the live MapLibre map, for the console.
