from __future__ import annotations

from qgis_cng_map.core.maplibre import StyleSource, split, zoom_range
from qgis_cng_map.core.tiles import capabilities_url, from_ogc_tileset, from_tilejson


def test_tilejson_gives_its_first_template():
    tiles = from_tilejson(
        {
            "tiles": ["tiles/{z}/{x}/{y}.pbf"],
            "minzoom": 2,
            "maxzoom": 14,
            "bounds": [-1, -2, 3, 4],
            "vector_layers": [{"id": "a"}],
            "attribution": "© Example",
        },
        "https://tiles.example.com/service.json",
    )
    assert tiles is not None
    assert tiles.template == "https://tiles.example.com/tiles/{z}/{x}/{y}.pbf"
    assert (tiles.minzoom, tiles.maxzoom) == (2, 14)
    assert tiles.bounds == (-1.0, -2.0, 3.0, 4.0)
    assert tiles.vector is True
    assert tiles.attribution == "© Example"


def test_a_tilejson_without_tiles_gives_nothing():
    assert from_tilejson({"tilejson": "3.0.0"}) is None


def test_an_ogc_tileset_becomes_an_xyz_template():
    tiles = from_ogc_tileset(
        {
            "dataType": "vector",
            "links": [
                {"rel": "self", "href": "https://api.example.com/tiles/WebMercatorQuad"},
                {
                    "rel": "item",
                    "type": "application/vnd.mapbox-vector-tile",
                    "href": "https://api.example.com/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}",
                },
            ],
            "tileMatrixSetLimits": [{"tileMatrix": "4"}, {"tileMatrix": "12"}],
            "boundingBox": {"lowerLeft": [-10, -5], "upperRight": [10, 5]},
        },
        "https://api.example.com/tiles/WebMercatorQuad",
    )
    assert tiles is not None
    assert tiles.template == "https://api.example.com/tiles/WebMercatorQuad/{z}/{y}/{x}"
    assert (tiles.minzoom, tiles.maxzoom) == (4, 12)
    assert tiles.vector is True
    assert tiles.bounds == (-10.0, -5.0, 10.0, 5.0)


def test_an_ogc_tileset_without_a_templated_item_link_gives_nothing():
    # The spec: the template lives in the tileset's templated item link, and
    # a client MUST NOT guess a tile path from href. A templated link under
    # another relation does not count, and neither does an untemplated item.
    document = {
        "links": [
            {"rel": "self", "href": "https://api.example.com/tiles/WebMercatorQuad"},
            {"rel": "item", "href": "https://api.example.com/tiles/WebMercatorQuad/0/0/0"},
            {"rel": "tile", "href": "https://api.example.com/{tileMatrix}/{tileRow}/{tileCol}"},
        ]
    }
    assert from_ogc_tileset(document, "https://api.example.com/tiles/WebMercatorQuad") is None
    assert from_ogc_tileset({}, "https://api.example.com/tiles/WebMercatorQuad") is None


def test_an_ogc_tileset_in_another_tile_matrix_set_gives_nothing():
    document = {"links": [{"rel": "item", "href": "https://a/{tileMatrix}/{tileRow}/{tileCol}"}]}
    assert from_ogc_tileset(document, None, "EuropeanETRS89_LAEAQuad") is None


def test_a_wmts_endpoint_gets_a_capabilities_query():
    assert capabilities_url("https://ows.example.com/wmts").endswith(
        "REQUEST=GetCapabilities&VERSION=1.0.0"
    )
    given = "https://ows.example.com/wmts?service=WMTS&request=GetCapabilities"
    assert capabilities_url(given) == given
    xml = "https://ows.example.com/WMTSCapabilities.xml"
    assert capabilities_url(xml) == xml


def test_a_style_splits_into_one_style_per_source():
    style = {
        "version": 8,
        "glyphs": "https://fonts.example.com/{fontstack}/{range}.pbf",
        "sprite": "sprites/basemap",
        "sources": {
            "osm": {
                "type": "vector",
                "tiles": ["https://t.example.com/{z}/{x}/{y}.pbf"],
                "maxzoom": 14,
            },
            "hills": {"type": "raster", "tiles": ["https://r.example.com/{z}/{x}/{y}.png"]},
            "live": {"type": "geojson", "data": "https://e.com/a.geojson"},
        },
        "layers": [
            {"id": "bg", "type": "background"},
            {"id": "roads", "type": "line", "source": "osm", "source-layer": "roads"},
            {"id": "relief", "type": "raster", "source": "hills"},
            {"id": "points", "type": "circle", "source": "live"},
        ],
    }
    parts = split(style, "https://styles.example.com/basemap.json")
    assert set(parts.by_source) == {"osm", "hills"}
    assert [layer["id"] for layer in parts.by_source["osm"]["layers"]] == ["bg", "roads"]
    assert parts.sprite == "https://styles.example.com/sprites/basemap"
    assert parts.glyphs is not None
    assert any("live" in note for note in parts.notes)
    osm = next(source for source in parts.sources if source.id == "osm")
    assert osm.vector is True
    assert osm.maxzoom == 14


# The Portolan basemap: one vector source that names only a TileJSON url, and
# a TileJSON that stops at zoom 15. Reading the url for its template alone
# left the basemap layer claiming zoom 22, a depth the archive does not hold.
PROTOMAPS = StyleSource(id="protomaps", kind="vector", url="https://t.example.com/pm.json")


def test_a_style_source_takes_the_zoom_range_of_the_tilejson_it_points_at():
    tiles = from_tilejson(
        {"tiles": ["https://t.example.com/{z}/{x}/{y}.mvt"], "minzoom": 0, "maxzoom": 15},
        "https://t.example.com/pm.json",
    )
    assert zoom_range(PROTOMAPS, tiles) == (0, 15)


def test_a_style_source_declaring_its_own_zooms_overrides_the_tilejson():
    tiles = from_tilejson(
        {"tiles": ["https://t.example.com/{z}/{x}/{y}.mvt"], "minzoom": 0, "maxzoom": 15},
        "https://t.example.com/pm.json",
    )
    source = StyleSource(id="protomaps", kind="vector", url=PROTOMAPS.url, minzoom=4, maxzoom=12)
    assert zoom_range(source, tiles) == (4, 12)


def test_a_style_source_with_no_tilejson_keeps_its_own_zooms():
    source = StyleSource(id="s", kind="vector", tiles=("https://t.example.com/{z}/{x}/{y}.mvt",))
    assert zoom_range(source) == (None, None)
    assert zoom_range(StyleSource(id="s", kind="vector", maxzoom=9)) == (None, 9)
