# What this implementation had to guess

Written while building the plugin against Cloud-Native Map 0.1.0. Each entry
names the part of the spec that left a decision open, what the plugin did,
and what would close it. Section names refer to
[the spec README](https://github.com/cholmes/cng-map-spec#readme).

## 1. Zoom is the only vocabulary, and QGIS has none (Map Object, Layer Object)

Every zoom field is "defined against the WebMercatorQuad tiling scheme
regardless of display projection", but QGIS layers and canvases work in scale
denominators. The resolution formula appears only in the *Inline profile*
section, as a STAC-extension conversion rule. It is the normative bridge for
any desktop client and belongs in the main body — with the pixel size it
assumes. The plugin uses the OGC 0.28 mm "standardized rendering pixel", which
QGIS's own WMS/WMTS code assumes; MapLibre's zoom maths assumes a 512 px tile
at 96 dpi. The two differ, so a `minzoom` lands at a slightly different
apparent scale in QGIS than in a browser.

A `pixel_size` note, or a worked zoom-to-scale example, would fix this.

## 2. The conversion latitude is per-document, the canvas is not (Inline profile)

`resolution = 156543.03392 × cos(latitude) / 2^zoom` is "evaluated at the
latitude of `view.center`". A QGIS scale range is fixed when the layer is
built, but the user then pans. A layer with `minzoom: 11` in a map centred at
48.2° appears at a different zoom once the user is at 60°. Nothing in the spec
acknowledges that a non-tiled client cannot honour a zoom bound exactly. A
sentence saying a scale-based client SHOULD evaluate at the document's
reference latitude, and that the bound is then approximate, would make this a
conformance statement rather than a guess.

## 3. Half-open zoom bounds have no scale equivalent (Layer Object, Extent Object)

`minzoom` is inclusive, a Layer's `maxzoom` is exclusive, and an Extent's
`maxzoom` is inclusive — three conventions in one document. QGIS has one
scale range with its own boundary convention. The plugin converts the
boundary zoom and accepts an off-by-one-level edge; a client cannot do
better. If the exclusive bound exists only to match MapLibre style layers,
say explicitly that clients MAY treat it as inclusive.

## 4. `projection` governs display, but nothing else (Map Object)

A document may say `projection: EPSG:25832` while every zoom, bbox and the
view centre stay in WebMercatorQuad and WGS 84. The plugin sets the project
CRS and leaves the scale conversion in Web Mercator, which means the layer
scale bounds are wrong by the local scale factor of the projection. The spec
should either state that zoom-derived limits are computed in Web Mercator and
re-projected, or say that `projection` is presentation only and clients MAY
ignore it for limits.

Nothing says what happens when a client cannot build the CRS, either. The
plugin keeps the project CRS and reports it.

## 5. PMTiles vector archives have no desktop path (Source Object)

QGIS 4.2 has no PMTiles vector tile provider — `pmtiles://` in a vector tile
URI is invalid in every form tried, and the only reader is GDAL's OGR PMTiles
driver, which hands back plain features at one zoom. So the spec's flagship
source type is the one that degrades most in QGIS: tiled drawing, overzoom
and the archive's own zoom range are all lost. (The sibling
`portolan-registry-qgis` plugin solves it by running a loopback HTTP tile
server over its own PMTiles reader — several hundred lines of client code the
spec implies but does not mention.)

**Resolved in 0.1.0**: `source.alternates` is now core, and the plugin uses
it — an `xyz` (`format: mvt`) alternate of a vector PMTiles archive renders
natively instead of through the GDAL fallback. What the rule as written still
leaves to the client:

- **"Support" is not a binary.** The walk is "the first delivery they
  support", with a MAY for "a later supported entry that serves it better".
  QGIS *supports* vector PMTiles in the sense that something draws, so a
  literal reading takes the canonical source and loses tiling. The plugin
  grades each delivery native / degraded / unsupported and prefers a native
  one. Two clients will disagree about what counts as degraded, and the
  document gives a publisher no way to express "this delivery is the fast
  one". A worked example in the spec — a vector PMTiles source with an `xyz`
  alternate, and the sentence that a client without a tiled reader SHOULD
  take the alternate — would align implementations.
- **An alternate can contradict the layer's `data_type`.** Nothing says an
  `xyz` alternate of a vector archive must carry `format: mvt`, and a client
  that guesses raster draws nothing. The plugin trusts `format`.
- **"Same data" is unverifiable.** The MUST that every entry deliver the same
  features and source-layer names cannot be checked by a client, and a stale
  alternate fails silently with the layer's style bound to nothing.

## 6. `ogc-tiles` requires a second fetch with no stated shape (Source Object)

"`href` is the tileset resource (its JSON carries the URL template); clients
substitute the template per the tile matrix set." The spec never says which
link relation carries the template. The plugin reads the first `item` link
whose href is templated, and rewrites `{tileMatrix}/{tileRow}/{tileCol}` to
`{z}/{y}/{x}`, which is only valid for WebMercatorQuad-like sets; for anything
else it skips the layer. Naming the relation (`item`) and saying that non-XYZ
tile matrix sets MAY be skipped would make this interoperable.

## 7. `wmts` gives an endpoint, QGIS wants capabilities (Source Object)

The `wmts` source has `href`, `layer`, `style`, `tile_matrix_set` and
`dimensions` — but QGIS's WMTS provider is built from a GetCapabilities
document, and nothing in the source says whether `href` is the capabilities
URL, the service endpoint, or a tile template. The plugin guesses: it appends
`SERVICE=WMTS&REQUEST=GetCapabilities` unless the href already has a request
or ends in `.xml`. The spec should say which one `href` is. The same question
applies to `wms`, where it matters less because the provider accepts a bare
endpoint.

No `format` field exists on `wmts` either, although `wms` has one, so the
plugin asks for `image/png` and hopes the layer offers it.

## 8. A `maplibre-style` basemap is a client capability test (Rendering)

The rendering algorithm says to "load the style whole" and to find a label
boundary inside its layers. A client that is not MapLibre can do neither. What
QGIS *can* do is read the style's `sources`, build one layer per tiled source,
and convert that source's style layers — which works well against OpenFreeMap
Liberty and the Portolan basemap styles, and gives up only on sources QGIS
cannot read (`pmtiles://`, inline GeoJSON). The spec would be more
implementable if it said that a client MAY render the basemap style's tiled
sources individually, and that `slot` has no meaning for such a client. As
written, the only conforming answer to "QGIS cannot render a MapLibre style"
is to drop the basemap.

## 9. Style binding assumes the client can test the data (Style Object)

"only style layers whose `source-layer` exists in the data apply — tested
against the data itself". Testing the data means reading a tile. For a file
source the rule is that `source-layer` is ignored, which is clear. For a
tiled source whose layer names are not yet known, the plugin applies every
style layer rather than none; the spec does not say which is safer. Making
`source_layers` RECOMMENDED on more than `pmtiles`, or stating the fallback,
would settle it.

## 10. One renderer per layer is the real style-conversion wall (Style Object)

The merge rules assume a client that can stack any number of style layers per
source. QGIS has exactly one renderer per layer (plus one labelling). The
plugin applies the first drawable style layer and reports the rest. A spec
note that a client with one symbol per layer SHOULD apply the first drawable
style layer and MUST report the others would make two such clients agree; at
the moment they would differ silently.

Related: the spec forbids `style` on an imagery source but the `cog` render
parameters live in `source`, so a client has two code paths for "how is this
drawn". The spec calls this asymmetry deliberate; it still means every editor
needs two restyle UIs.

## 11. Local files are a round-trip hole, not only an editor warning (Known gaps)

The gap list says editors MUST warn that drag-and-dropped layers are dropped.
In a desktop client *most* layers are local files, so exporting a real QGIS
project writes a document that silently contains a fraction of what the user
sees. A `source.local` marker that names the file (invalid for publication,
valid for a working document) would let a desktop client save and reopen its
own work, which is what users will expect first.

## 12. No place for the report (General rules)

"a client that does not support a source type SHOULD skip the layer and
inform the user". Every client will therefore produce a list of warnings, and
every client's list will be shaped differently. The spec could define a small
diagnostics vocabulary — per layer: `skipped`, `partial`, `loaded`, plus a
message — so that a map document opened in two clients can be compared.

## 13. Smaller things

- `opacity` says clients multiply named paint properties and MAY approximate
  where that is impossible. A layer-wide opacity is the approximation every
  non-MapLibre client will use; say so.
- `popup.trigger` has no meaning on a desktop client where hover tips and
  click identification are different features; both exist, neither matches.
- `legend` is authored content with no consumer in QGIS. A client that
  derives its legend from symbology has no way to say "the author's legend
  disagrees with what I drew".
- The `geojson` source allows inline `data`, so a Source Object can have no
  `href` — the only case in the union. A validator has to special-case it,
  and so does every exporter.
- `view.pitch` is kept for extruded data while 3D is out of scope; a 2D
  client has no use for it and no way to say so.


## 14. Out-of-band discovery: what to write back, and when to stop

The discovery rule (added after this plugin's first pass) says clients MAY
join a source's `href` against a tile service's index, that discovered
deliveries rank after the document's own, that clients SHOULD say when they
use one, and that editors SHOULD write them into `alternates` on save. All
four were implementable as written. What it does not say:

- **Which URL spelling is the join key.** The same object is reachable as
  `s3://bucket/key` and `https://data.source.coop/bucket/key`, and a service
  index is keyed on whichever the publisher wrote. The plugin tries the href
  as given, then without a query, then the other Source Cooperative
  spelling. A spec sentence that a client SHOULD try equivalent spellings,
  or a service convention to index all of them, would settle it.
- **Whether a discovered delivery may be written back with its own
  provenance.** The plugin writes a plain Source Object into `alternates`,
  with nothing saying it was discovered rather than authored — which is the
  right document (unknown fields would be noise), but it means a later reader
  cannot tell an author's promise from a client's guess, and the "editors
  MUST drop or re-verify alternates when they rewrite a source" rule has no
  way to know which entries were verified by a human.
- **When the lookup may run.** A client that looks every source up on every
  load turns one map into N requests against a third-party service. The
  plugin looks up only the layers it would otherwise draw badly, caches per
  session, and never lets a failure affect the load. Saying that a client
  SHOULD only look up deliveries it needs, and MUST treat the lookup as
  advisory, would keep a well-meaning client from hammering a service.
- **Raster presets are not render parameters.** A discovered raster delivery
  from this service is a named preset, while the document's `cog` source
  carries `rescale`/`colormap_name`. The spec's "an alternate SHOULD produce
  the same visual result" cannot be honoured by a preset that was not built
  from those parameters, and a client cannot tell. The plugin takes the first
  preset and says so.
