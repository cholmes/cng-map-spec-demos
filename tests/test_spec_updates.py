"""The post-0.1.0 spec changes: zoom_range, tooltip, purpose, parent, local…"""

from __future__ import annotations

import json
from pathlib import Path

from qgis_cng_map.core.document import parse
from qgis_cng_map.core.export import build as export_build
from qgis_cng_map.core.plan import DEGRADED, NATIVE, build, choose, quality
from tests.simulate import draft_of

PMTILES = {"type": "pmtiles", "href": "https://d.example.com/a.pmtiles", "data_type": "vector"}
XYZ_MVT = {"type": "xyz", "href": "https://tiles.example.com/a/{z}/{x}/{y}.mvt", "format": "mvt"}


def document(fields: dict, base: str | None = None):
    return parse(
        json.dumps({"map_version": "0.1.0", "type": "Map", "title": "t", "layers": [], **fields}),
        base,
    )


def layer_document(layer_fields: dict, base: str | None = None):
    layer = {"id": "a", "title": "A", "source": dict(PMTILES), **layer_fields}
    return document({"layers": [layer]}, base)


# --- extent.zoom_range -------------------------------------------------------


def test_extent_zoom_range_parses():
    read = document({"extent": {"bbox": [0, 0, 1, 1], "zoom_range": [3, 12]}})
    assert read.extent.minzoom == 3
    assert read.extent.maxzoom == 12
    assert read.extent.zoom_range == (3, 12)


def test_the_legacy_extent_spelling_still_reads():
    read = document({"extent": {"minzoom": 3, "maxzoom": 12}})
    assert read.extent.zoom_range == (3, 12)


def test_zoom_range_wins_over_the_legacy_spelling():
    read = document({"extent": {"zoom_range": [2, 10], "minzoom": 3, "maxzoom": 12}})
    assert read.extent.zoom_range == (2, 10)


def test_the_export_writes_only_zoom_range():
    original = document({"extent": {"bbox": [0, 0, 1, 1], "minzoom": 3, "maxzoom": 12}})
    written, _notes = export_build(draft_of(original))
    assert written["extent"]["zoom_range"] == [3.0, 12.0]
    assert "minzoom" not in written["extent"]
    assert "maxzoom" not in written["extent"]


# --- popup, tooltip, highlight ----------------------------------------------


def test_a_legacy_hover_popup_reads_as_a_tooltip():
    layer = layer_document({"popup": {"attributes": ["name"], "trigger": "hover"}}).layers[0]
    assert layer.popup is None
    assert layer.tooltip is not None
    assert layer.tooltip.attributes == ("name",)


def test_a_click_popup_stays_a_popup():
    layer = layer_document({"popup": {"attributes": ["name"], "trigger": "click"}}).layers[0]
    assert layer.popup is not None
    assert layer.tooltip is None


def test_a_layer_can_carry_both_popup_and_tooltip():
    layer = layer_document(
        {"popup": {"attributes": ["name", "details"]}, "tooltip": {"attributes": ["name"]}}
    ).layers[0]
    assert layer.popup.attributes == ("name", "details")
    assert layer.tooltip.attributes == ("name",)


def test_highlight_is_read_and_reported_approximated():
    plan = build(layer_document({"highlight": True}))
    assert plan.entries[0].layer.highlight is True
    assert any("highlight" in note for note in plan.entries[0].notes)


# --- alternates: purpose -----------------------------------------------------


def test_a_native_primary_beats_a_native_rendered_alternate():
    read = layer_document({"source": {**PMTILES, "data_type": "raster", "alternates": [XYZ_MVT]}})
    drawn, index, _rank, _reason = choose(read.layers[0].source)
    assert (drawn.type, index) == ("pmtiles", 0)


def test_a_demoted_purpose_yields_to_an_equally_readable_delivery():
    read = layer_document(
        {
            "source": {
                "type": "zarr",
                "href": "https://e.com/a.zarr",
                "alternates": [
                    {**XYZ_MVT, "purpose": "rendered"},
                    {"type": "xyz", "href": "https://e.com/b/{z}/{x}/{y}.png", "purpose": "faster"},
                ],
            }
        }
    )
    drawn, index, rank, _reason = choose(read.layers[0].source)
    assert (index, rank) == (2, NATIVE)
    assert drawn.get("purpose") == "faster"


def test_a_rendered_alternate_is_still_used_when_capabilities_force_it():
    read = layer_document(
        {
            "source": {
                "type": "zarr",
                "href": "https://e.com/a.zarr",
                "alternates": [{**XYZ_MVT, "purpose": "rendered"}],
            }
        }
    )
    drawn, index, rank, _reason = choose(read.layers[0].source)
    assert (drawn.type, index, rank) == ("xyz", 1, NATIVE)
    plan = build(read)
    assert any("'rendered'" in note for note in plan.entries[0].notes)


def test_a_demoted_native_alternate_beats_a_degraded_primary():
    # The capability-forced case: the primary is readable but badly.
    read = layer_document(
        {"source": {**PMTILES, "alternates": [{**XYZ_MVT, "purpose": "rendered"}]}}
    )
    drawn, index, rank, _reason = choose(read.layers[0].source)
    assert (drawn.type, index, rank) == ("xyz", 1, NATIVE)


# --- groups: parent ----------------------------------------------------------


def test_group_parent_parses_and_round_trips():
    read = document(
        {
            "groups": [
                {"id": "outer", "title": "Outer"},
                {"id": "inner", "title": "Inner", "parent": "outer"},
            ],
            "layers": [{"id": "a", "title": "A", "source": dict(PMTILES), "group": "inner"}],
        }
    )
    assert read.groups[1].parent == "outer"
    written, _notes = export_build(draft_of(read))
    groups = {group["id"]: group for group in written["groups"]}
    # The empty outer group is kept: its child holds a layer.
    assert set(groups) == {"outer", "inner"}
    assert groups["inner"]["parent"] == "outer"
    assert "parent" not in groups["outer"]


def test_a_parentless_tree_writes_no_parent_and_drops_empty_groups():
    read = document(
        {
            "groups": [{"id": "used"}, {"id": "empty"}],
            "layers": [{"id": "a", "title": "A", "source": dict(PMTILES), "group": "used"}],
        }
    )
    written, _notes = export_build(draft_of(read))
    assert [group["id"] for group in written["groups"]] == ["used"]


# --- local source ------------------------------------------------------------


def test_a_local_source_resolves_against_the_document_directory(tmp_path: Path):
    data = tmp_path / "rivers.geojson"
    data.write_text('{"type": "FeatureCollection", "features": []}')
    read = layer_document(
        {"source": {"type": "local", "name": "rivers.geojson"}},
        base=str(tmp_path / "map.json"),
    )
    source = read.layers[0].source
    assert source.href == str(data)
    rank, reason = quality(source)
    assert rank == NATIVE
    assert "rivers.geojson" in reason


def test_a_missing_local_file_is_degraded_with_its_name(tmp_path: Path):
    read = layer_document(
        {"source": {"type": "local", "name": "gone.gpkg"}}, base=str(tmp_path / "map.json")
    )
    rank, reason = quality(read.layers[0].source)
    assert rank == DEGRADED
    assert "gone.gpkg" in reason


def test_a_local_source_round_trips_without_an_href(tmp_path: Path):
    data = tmp_path / "rivers.geojson"
    data.write_text('{"type": "FeatureCollection", "features": []}')
    read = layer_document(
        {"source": {"type": "local", "name": "rivers.geojson", "size": 46}},
        base=str(tmp_path / "map.json"),
    )
    written, notes = export_build(draft_of(read))
    source = written["layers"][0]["source"]
    assert source["type"] == "local"
    assert source["name"] == "rivers.geojson"
    assert "href" not in source
    assert any("working document" in note for note in notes)


def test_a_published_export_refuses_a_local_source(tmp_path: Path):
    read = layer_document(
        {"source": {"type": "local", "name": "rivers.geojson"}},
        base=str(tmp_path / "map.json"),
    )
    written, notes = export_build(draft_of(read), published=True)
    assert written["layers"] == []
    assert any("this machine" in note for note in notes)


# --- the fields QGIS has no state for ----------------------------------------


def test_projection_object_form_yields_its_code():
    read = document({"projection": {"code": "EPSG:28992", "def": "+proj=sterea …"}})
    assert read.projection == "EPSG:28992"
    assert read.projection_info["def"] == "+proj=sterea …"


def test_esris_102100_reads_as_web_mercator():
    assert document({"projection": "102100"}).projection == "EPSG:3857"
    assert document({"projection": {"code": "ESRI:102100"}}).projection == "EPSG:3857"


def test_style_spec_interaction_and_projection_round_trip():
    read = document(
        {
            "projection": {"code": "EPSG:28992"},
            "style_spec": {"dialect": "maplibre"},
            "interaction": {"scroll_zoom": False},
        }
    )
    written, _notes = export_build(draft_of(read))
    assert written["projection"] == {"code": "EPSG:28992"}
    assert written["style_spec"] == {"dialect": "maplibre"}
    assert written["interaction"] == {"scroll_zoom": False}


def test_switched_off_interaction_is_reported_approximated():
    plan = build(document({"interaction": {"scroll_zoom": False, "keyboard": True}}))
    assert any("scroll_zoom" in note for note in plan.notes)


def test_an_auth_hint_is_surfaced_in_the_layer_notes():
    read = layer_document(
        {
            "source": {
                "type": "xyz",
                "href": "https://tiles.example.com/{z}/{x}/{y}.png",
                "auth": {"scheme": "query-param", "name": "api_key"},
            }
        }
    )
    plan = build(read)
    note = next(note for note in plan.entries[0].notes if "credentials" in note)
    assert "query-param" in note
    assert "api_key" in note


def test_legend_values_are_ignored_with_a_note():
    read = layer_document(
        {"legend": {"entries": [{"label": "CA", "values": ["CA"], "color": "#f00"}]}}
    )
    plan = build(read)
    assert any("legend" in note.lower() and "values" in note for note in plan.entries[0].notes)
