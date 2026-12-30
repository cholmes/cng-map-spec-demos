from __future__ import annotations

from qgis_cng_map.core import uris
from qgis_cng_map.core.export import GroupDraft, LayerDraft, ProjectDraft, SourceDraft, build
from qgis_cng_map.core.style import Category, Renderer, Symbol
from qgis_cng_map.core.zoom import scale_for_zoom


def remote_layer(**kwargs):
    defaults = {
        "id": "fields",
        "title": "Field boundaries",
        "source": SourceDraft(type="flatgeobuf", href="https://data.example.com/fields.fgb"),
    }
    return LayerDraft(**{**defaults, **kwargs})


def test_a_project_becomes_a_map_document():
    draft = ProjectDraft(
        title="My map",
        layers=[remote_layer()],
        center=(9.75, 48.2),
        scale=scale_for_zoom(10, 48.2),
    )
    document, notes = build(draft)
    assert document["type"] == "Map"
    assert document["map_version"] == "0.1.0"
    assert document["title"] == "My map"
    assert document["view"]["zoom"] == 10
    assert document["view"]["center"] == [9.75, 48.2]
    assert document["layers"][0]["source"]["type"] == "flatgeobuf"
    assert notes == []


def test_a_working_export_writes_a_local_file_layer_as_a_local_source():
    draft = ProjectDraft(
        title="Local",
        layers=[remote_layer(source=SourceDraft(type="geojson", href="/home/me/a.geojson"))],
    )
    document, notes = build(draft)
    assert document["layers"][0]["source"]["type"] == "local"
    assert document["layers"][0]["source"]["name"] == "a.geojson"
    assert "href" not in document["layers"][0]["source"]
    assert any("working document" in note for note in notes)


def test_a_published_export_leaves_a_local_file_layer_out_with_a_warning():
    draft = ProjectDraft(
        title="Local",
        layers=[remote_layer(source=SourceDraft(type="geojson", href="/home/me/a.geojson"))],
    )
    document, notes = build(draft, published=True)
    assert document["layers"] == []
    assert any("this machine" in note for note in notes)


def test_a_layer_with_no_known_source_is_left_out():
    document, notes = build(ProjectDraft(title="x", layers=[remote_layer(source=None)]))
    assert document["layers"] == []
    assert notes


def test_scale_limits_become_zooms():
    draft = ProjectDraft(
        title="x",
        layers=[
            remote_layer(min_scale=scale_for_zoom(11, 48.2), max_scale=scale_for_zoom(16, 48.2))
        ],
        center=(9.75, 48.2),
        scale=scale_for_zoom(10, 48.2),
    )
    document, _notes = build(draft)
    assert document["layers"][0]["minzoom"] == 11
    assert document["layers"][0]["maxzoom"] == 16


def test_groups_are_written_only_when_they_have_members():
    draft = ProjectDraft(
        title="x",
        layers=[remote_layer(group="flood")],
        groups=[
            GroupDraft(id="flood", title="Flood", exclusive=True),
            GroupDraft(id="empty", title="Empty"),
        ],
    )
    document, _notes = build(draft)
    assert [group["id"] for group in document["groups"]] == ["flood"]
    assert document["groups"][0]["visibility_mode"] == "exclusive"
    assert document["layers"][0]["group"] == "flood"


def test_a_single_symbol_becomes_an_inline_maplibre_layer():
    draft = ProjectDraft(
        title="x",
        layers=[
            remote_layer(
                renderer=Renderer(
                    kind="single",
                    symbol=Symbol(
                        geometry="point",
                        color="#d9664e",
                        size=6,
                        outline_color="#ffffff",
                        outline_width=1.5,
                    ),
                )
            )
        ],
    )
    document, _notes = build(draft)
    style = document["layers"][0]["style"]["layers"][0]
    assert style["type"] == "circle"
    assert style["source"] == "data"
    assert style["paint"]["circle-color"] == "#d9664e"
    assert style["paint"]["circle-radius"] == 6
    assert style["paint"]["circle-stroke-width"] == 1.5


def test_categories_become_a_match_expression():
    renderer = Renderer(
        kind="categorized",
        symbol=Symbol(geometry="fill", color="#cccccc"),
        attribute="crop",
        categories=(
            Category(value="wheat", symbol=Symbol(geometry="fill", color="#ffcc00"), label="wheat"),
        ),
    )
    document, _notes = build(ProjectDraft(title="x", layers=[remote_layer(renderer=renderer)]))
    paint = document["layers"][0]["style"]["layers"][0]["paint"]["fill-color"]
    assert paint == ["match", ["get", "crop"], "wheat", "#ffcc00", "#cccccc"]


def test_a_basemap_layer_goes_in_the_basemap_slot():
    draft = ProjectDraft(
        title="x",
        layers=[
            remote_layer(
                id="base",
                basemap=True,
                source=SourceDraft(type="xyz", href="https://t.example.com/{z}/{x}/{y}.png"),
            ),
            remote_layer(),
        ],
    )
    document, _notes = build(draft)
    assert document["basemap"]["source"]["type"] == "xyz"
    assert [layer["id"] for layer in document["layers"]] == ["fields"]


def test_qgis_xyz_uris_parse_back_to_a_source():
    source, note = uris.parse(
        "wms", "type=xyz&url=https://t.example.com/%7Bz%7D/%7Bx%7D/%7By%7D.png&zmax=18&zmin=2"
    )
    assert note is None
    assert source is not None
    assert source.type == "xyz"
    assert source.href == "https://t.example.com/{z}/{x}/{y}.png"
    assert source.extra == {"format": "png", "min_tile_zoom": 2, "max_tile_zoom": 18}


def test_qgis_wms_and_wmts_uris_parse_back():
    source, _note = uris.parse(
        "wms", "url=https://ows.example.com/wms&layers=soil&styles=&format=image/png&crs=EPSG:3857"
    )
    assert source is not None
    assert source.type == "wms"
    assert source.extra["layers"] == ["soil"]
    source, _note = uris.parse(
        "wms", "url=https://ows.example.com/wmts&layers=imagery&tileMatrixSet=WebMercatorQuad"
    )
    assert source is not None
    assert source.type == "wmts"
    assert source.extra["layer"] == "imagery"


def test_vsicurl_paths_parse_back_to_file_sources():
    for path, kind in (
        ("/vsicurl/https://e.com/a.tif", "cog"),
        ("/vsicurl/https://e.com/a.fgb", "flatgeobuf"),
        ("/vsicurl/https://e.com/a.parquet", "geoparquet"),
        ("/vsicurl/https://e.com/a.geojson|layername=a", "geojson"),
    ):
        source, note = uris.parse("ogr", path)
        assert note is None
        assert source is not None
        assert source.type == kind
        assert source.href.startswith("https://")


def test_an_unknown_provider_is_reported():
    source, note = uris.parse("postgres", "dbname=x table=y")
    assert source is None
    assert note is not None
