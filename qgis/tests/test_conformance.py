"""The conformance gaps a spec review found: view.bbox, status, slots, losses."""

from __future__ import annotations

import json

import pytest

from qgis_cng_map.core import portrayal
from qgis_cng_map.core.credentials import credential_params
from qgis_cng_map.core.credentials import warning as credential_warning
from qgis_cng_map.core.document import parse
from qgis_cng_map.core.export import build as export_build
from qgis_cng_map.core.export import identifier
from qgis_cng_map.core.maplibre import split
from qgis_cng_map.core.plan import build, group_cycles
from qgis_cng_map.core.report import (
    APPROXIMATED,
    FAILED,
    HIDDEN,
    HIDDEN_BY_GROUP,
    LOADED,
    LOADING,
    SKIPPED,
    LayerReport,
)
from qgis_cng_map.core.style import convert, merge
from qgis_cng_map.core.tiles import from_ogc_tileset, from_tilejson, xyz_template
from tests.simulate import draft_of

FGB = {"type": "flatgeobuf", "href": "https://data.example.com/a.fgb"}


def document(fields: dict, base: str | None = None):
    return parse(
        json.dumps({"map_version": "0.1.0", "type": "Map", "title": "t", "layers": [], **fields}),
        base,
    )


def layer_document(layer_fields: dict, **fields):
    layer = {"id": "a", "title": "A", "source": dict(FGB), **layer_fields}
    return document({"layers": [layer], **fields})


# --- view.bbox ---------------------------------------------------------------


def test_a_bbox_only_view_is_read_as_a_view():
    view = document({"view": {"bbox": [-78.0, 17.0, -75.0, 19.0], "bearing": 20}}).view
    assert view is not None
    assert view.bbox == (-78.0, 17.0, -75.0, 19.0)
    assert view.centred is False
    assert view.bearing == 20


def test_a_bbox_wins_over_a_centre_and_zoom_in_the_same_view():
    view = document({"view": {"bbox": [0, 0, 1, 1], "center": [9.0, 48.0], "zoom": 10}}).view
    assert view is not None
    # Both forms are kept, but the box is the authored intent and the one a
    # client fits; qgis_io.project branches on it first.
    assert view.bbox == (0.0, 0.0, 1.0, 1.0)
    assert view.centred is True


def test_a_view_with_neither_form_is_no_view():
    assert document({"view": {"bearing": 30}}).view is None


def test_a_bbox_view_sets_the_latitude_the_scales_convert_at():
    plan = build(document({"view": {"bbox": [-78.0, 16.0, -75.0, 20.0]}}))
    assert plan.latitude == pytest.approx(18.0)


def test_an_export_says_it_dropped_the_authored_view_bbox():
    read = document({"view": {"bbox": [0, 0, 1, 1], "center": [9.0, 48.0], "zoom": 10}})
    _written, notes = export_build(draft_of(read))
    assert any("bbox" in note and "dropped" in note for note in notes)


def test_a_bbox_only_view_survives_when_there_is_no_canvas_to_read():
    read = document({"view": {"bbox": [-78.0, 17.0, -75.0, 19.0], "bearing": 15}})
    written, notes = export_build(draft_of(read))
    assert written["view"] == {"bbox": [-78.0, 17.0, -75.0, 19.0], "bearing": 15}
    assert not any("dropped" in note for note in notes)


def test_an_export_keeps_the_views_bearing_and_pitch():
    read = document({"view": {"center": [9.0, 48.0], "zoom": 10, "bearing": 45, "pitch": 30}})
    written, _notes = export_build(draft_of(read))
    assert written["view"]["bearing"] == 45
    assert written["view"]["pitch"] == 30


# --- what the export surfaces ------------------------------------------------


def test_the_map_fields_qgis_has_no_state_for_are_written_back_with_a_note():
    read = document(
        {
            "id": "a-map",
            "attribution": "© Someone",
            "license": "CC-BY-4.0",
            "created": "2026-01-01T00:00:00Z",
            "keywords": ["flood"],
            "extensions": ["https://example.com/schema.json"],
            "legend": {"entries": [{"label": "x", "symbol": {"type": "fill", "color": "#f00"}}]},
            "links": [{"rel": "derived_from", "href": "https://maps.example.com/parent.map.json"}],
        }
    )
    written, notes = export_build(draft_of(read))
    for name in ("id", "attribution", "license", "created", "keywords", "extensions", "legend"):
        assert name in written, name
    assert written["links"][0]["rel"] == "derived_from"
    # One note per class of field, so the user can act on the list.
    for fragment in ("the map id", "the keywords", "the map-level legend", "the links"):
        assert any(fragment in note for note in notes), fragment


def test_the_layer_fields_qgis_has_no_state_for_are_written_back_with_a_note():
    read = layer_document(
        {
            "slot": "above-labels",
            "popup": {"attributes": ["name"]},
            "tooltip": {"attributes": ["name"]},
            "highlight": True,
            "legend": {"entries": [{"label": "x", "symbol": {"type": "fill", "color": "#f00"}}]},
            "provenance": {"href": "https://catalog.example.com/item.json"},
        }
    )
    written, notes = export_build(draft_of(read))
    layer = written["layers"][0]
    assert layer["slot"] == "above-labels"
    assert layer["popup"] == {"attributes": ["name"]}
    assert layer["tooltip"] == {"attributes": ["name"]}
    assert layer["highlight"] is True
    assert layer["legend"]["entries"][0]["label"] == "x"
    assert layer["provenance"]["href"] == "https://catalog.example.com/item.json"
    for fragment in ("popup", "tooltip", "highlight", "legend", "provenance", "slot"):
        assert any(fragment in note for note in notes), fragment


def test_a_layer_id_survives_rather_than_being_rederived_from_the_title():
    read = layer_document({"id": "tci", "title": "True colour image"})
    written, _notes = export_build(draft_of(read))
    assert written["layers"][0]["id"] == "tci"
    # The fallback is only for a layer with no recorded id, and it is where
    # two layers sharing a title would collide.
    assert identifier("True colour image") == "true-colour-image"
    assert identifier("True colour image") == identifier("True Colour Image!")


def test_an_export_does_not_carry_the_parents_thumbnail():
    read = document({"thumbnail": "https://maps.example.com/thumb.webp"})
    written, notes = export_build(draft_of(read))
    assert "thumbnail" not in written
    assert any("thumbnail" in note for note in notes)


# --- style merge and the stylesheet a layer tracks ----------------------------


def test_the_symbology_is_written_as_a_patch_of_the_style_layer_it_came_from():
    read = layer_document(
        {
            "style": {
                "href": "https://styles.example.com/fields.json",
                "layers": [
                    {"id": "publisher-fill", "type": "fill", "paint": {"fill-color": "#abcdef"}}
                ],
            }
        }
    )
    written, _notes = export_build(draft_of(read))
    style = written["layers"][0]["style"]
    assert style["href"] == "https://styles.example.com/fields.json"
    # The override names the style layer it patches: one naming an id the
    # referenced style lacks would be ignored by the next reader.
    assert style["layers"][0]["id"] == "publisher-fill"
    assert style["layers"][0]["paint"]["fill-color"] == "#abcdef"


def test_an_override_of_a_missing_id_is_ignored_rather_than_appended():
    assert merge([{"id": "a", "type": "fill"}], ({"id": "z", "type": "line"},)) == [
        {"id": "a", "type": "fill"}
    ]


# --- degraded slot placement --------------------------------------------------


def test_a_below_labels_overlay_is_reported_per_layer():
    read = layer_document(
        {},
        basemap={
            "id": "base",
            "source": {"type": "xyz", "href": "https://t.example.com/{z}/{x}/{y}.png"},
        },
    )
    plan = build(read)
    overlay = next(entry for entry in plan.entries if not entry.basemap)
    assert any("below-labels" in note for note in overlay.notes)
    basemap = next(entry for entry in plan.entries if entry.basemap)
    assert not any("below-labels" in note for note in basemap.notes)


def test_an_above_labels_overlay_is_what_qgis_can_honour():
    read = layer_document(
        {"slot": "above-labels"},
        basemap={
            "id": "base",
            "source": {"type": "xyz", "href": "https://t.example.com/{z}/{x}/{y}.png"},
        },
    )
    overlay = next(entry for entry in build(read).entries if not entry.basemap)
    assert not any("below-labels" in note for note in overlay.notes)


def test_no_basemap_means_no_labels_to_be_below():
    overlay = build(layer_document({})).entries[0]
    assert not any("below-labels" in note for note in overlay.notes)


# --- the status vocabulary ----------------------------------------------------


def test_the_status_vocabulary_is_the_specs_own():
    assert (LOADING, LOADED, APPROXIMATED, HIDDEN, HIDDEN_BY_GROUP, SKIPPED, FAILED) == (
        "loading",
        "loaded",
        "approximated",
        "hidden",
        "hidden-by-group",
        "skipped",
        "failed",
    )


def test_a_status_only_ever_falls():
    record = LayerReport(layer_id="a", title="A", source_type="flatgeobuf")
    record.downgrade(APPROXIMATED)
    record.downgrade(LOADED)
    assert record.status == APPROXIMATED
    record.downgrade(HIDDEN)
    assert record.status == HIDDEN
    record.downgrade(FAILED)
    assert record.status == FAILED


def test_an_exclusive_group_names_the_member_that_took_the_slot():
    read = document(
        {
            "groups": [{"id": "flood", "visibility_mode": "exclusive"}],
            "layers": [
                {"id": "a", "source": dict(FGB), "group": "flood"},
                {"id": "b", "source": dict(FGB), "group": "flood"},
            ],
        }
    )
    plan = build(read)
    first, second = plan.entries
    assert first.hidden_by == "b"
    assert first.visible is False
    assert any("'b'" in note for note in first.notes)
    assert second.hidden_by is None
    assert second.visible is True


# --- default portrayal ---------------------------------------------------------


def test_the_default_portrayal_is_the_specs_own_four_layers():
    assert [layer["id"] for layer in portrayal.DEFAULT_PORTRAYAL] == [
        "default-fill",
        "default-fill-outline",
        "default-line",
        "default-circle",
    ]
    assert all(layer["source"] == "data" for layer in portrayal.DEFAULT_PORTRAYAL)


@pytest.mark.parametrize(
    ("geometry", "colour"),
    [("fill", "#4a6f8a"), ("line", "#2c4557"), ("point", "#4a6f8a")],
)
def test_a_style_less_feature_layer_draws_the_default_portrayal(geometry, colour):
    layers = portrayal.for_geometry(geometry)
    assert layers
    # The geometry-type filter is dropped: QGIS selects by the layer's own
    # geometry, so keeping it would only report a filter it cannot convert.
    assert all("filter" not in layer for layer in layers)
    result = convert(layers, geometry_hint=geometry)
    assert result.renderer is not None
    assert result.renderer.symbol.color == colour


# --- maplibre-style as an overlay ------------------------------------------------


def basemap_style() -> dict:
    return {
        "version": 8,
        "sources": {"base": {"type": "vector", "tiles": ["https://t.example.com/{z}/{x}/{y}.pbf"]}},
        "layers": [
            {"id": "bg", "type": "background", "paint": {"background-color": "#fff"}},
            {"id": "roads", "type": "line", "source": "base", "source-layer": "roads"},
        ],
    }


def test_a_basemap_style_keeps_its_background():
    parts = split(basemap_style())
    assert [layer["id"] for layer in parts.by_source["base"]["layers"]] == ["bg", "roads"]


def test_an_overlay_style_drops_its_background():
    parts = split(basemap_style(), basemap=False)
    # A background covers everything below it, which for an overlay means the
    # basemap, so the spec says to drop it.
    assert [layer["id"] for layer in parts.by_source["base"]["layers"]] == ["roads"]
    assert any("background" in note and "Dropped" in note for note in parts.notes)


# --- data_type precedence --------------------------------------------------------


def test_a_tilejson_that_names_vector_layers_says_so_itself():
    tiles = from_tilejson({"tiles": ["https://t.example.com/{z}/{x}/{y}.pbf"], "vector_layers": []})
    assert tiles is not None
    assert (tiles.vector, tiles.vector_known) == (True, True)


def test_a_tilejson_without_vector_layers_leaves_data_type_to_decide():
    tiles = from_tilejson({"tiles": ["https://t.example.com/{z}/{x}/{y}.png"]})
    assert tiles is not None
    assert tiles.vector_known is False


def test_an_ogc_tileset_states_its_data_class_in_its_media_type():
    tiles = from_ogc_tileset(
        {
            "links": [
                {
                    "rel": "item",
                    "href": "https://t.example.com/{tileMatrix}/{tileRow}/{tileCol}",
                    "type": "application/vnd.mapbox-vector-tile",
                }
            ]
        }
    )
    assert tiles is not None
    assert (tiles.vector, tiles.vector_known) == (True, True)


# --- wmts template ----------------------------------------------------------------


def test_a_wmts_template_rewrites_to_the_xyz_variables():
    assert (
        xyz_template("https://t.example.com/a/{TileMatrix}/{TileRow}/{TileCol}.png")
        == "https://t.example.com/a/{z}/{y}/{x}.png"
    )
    assert xyz_template("https://t.example.com/{z}/{x}/{y}.png").endswith("{z}/{x}/{y}.png")
    assert xyz_template("https://t.example.com/a.png") is None


# --- credentials --------------------------------------------------------------------


@pytest.mark.parametrize(
    "name", ["token", "key", "apikey", "api_key", "sig", "signature", "sv", "X-Amz-Signature"]
)
def test_a_credential_shaped_query_parameter_is_spotted(name):
    assert credential_params(f"https://t.example.com/a?{name}=secret") == (name,)


def test_an_ordinary_query_string_is_left_alone():
    assert credential_params("https://t.example.com/a?layer=roads&srs=EPSG:3857") == ()
    assert credential_warning("https://t.example.com/a") is None


def test_a_credential_in_a_source_url_is_warned_about_on_open_and_on_save():
    read = layer_document(
        {"source": {"type": "flatgeobuf", "href": "https://data.example.com/a.fgb?api_key=abc"}}
    )
    plan = build(read)
    assert any("credential-shaped" in note for note in plan.entries[0].notes)
    _written, notes = export_build(draft_of(read))
    assert any("must not embed credentials" in note for note in notes)


# --- version tolerance and group cycles ------------------------------------------------


def test_a_major_version_mismatch_is_reported_at_map_level():
    plan = build(document({"map_version": "1.0.0"}))
    assert any("major version" in note for note in plan.notes)


def test_a_minor_bump_within_the_same_major_reads_with_the_unknown_fields_rule():
    plan = build(document({"map_version": "0.1.4"}))
    assert any("unknown-fields" in note for note in plan.notes)
    assert not any("may be misread" in note for note in plan.notes)


def test_the_version_this_plugin_implements_says_nothing():
    assert build(document({})).notes == []


def test_a_group_cycle_is_reported_at_map_level_rather_than_followed():
    read = document(
        {
            "groups": [
                {"id": "a", "parent": "b"},
                {"id": "b", "parent": "a"},
                {"id": "c"},
            ]
        }
    )
    assert sorted(group_cycles(read)) == ["a", "b"]
    assert any("reachable from" in note for note in build(read).notes)


def test_a_map_level_legend_is_reported_once():
    read = document(
        {"legend": {"entries": [{"label": "x", "symbol": {"type": "fill", "color": "#f00"}}]}}
    )
    notes = [note for note in build(read).notes if "map-level legend" in note]
    assert len(notes) == 1


def test_a_plain_layer_legend_is_reported_too():
    read = layer_document(
        {"legend": {"entries": [{"label": "x", "symbol": {"type": "fill", "color": "#f00"}}]}}
    )
    assert any("authored legend" in note for note in build(read).entries[0].notes)


# --- derived_from on fork / save-as -------------------------------------------


def test_an_export_of_a_document_opened_from_a_url_records_derived_from():
    read = document({}, "https://maps.example.com/parent.map.json")
    written, notes = export_build(draft_of(read))
    assert [link for link in written["links"] if link["rel"] == "derived_from"] == [
        {
            "rel": "derived_from",
            "href": "https://maps.example.com/parent.map.json",
            "type": "application/json",
            "title": "t",
        }
    ]
    assert any("derived_from" in note and "fork" in note for note in notes)


def test_the_parents_self_link_names_the_parent_and_is_not_kept_as_our_own():
    read = document(
        {"links": [{"rel": "self", "href": "https://maps.example.com/canonical.map.json"}]},
        "https://cdn.example.com/mirror.map.json",
    )
    written, notes = export_build(draft_of(read))
    links = written["links"]
    # The self link wins over the fetch URL as the document's own URL, so the
    # fork's parent is the canonical spelling.
    assert [link["href"] for link in links if link["rel"] == "derived_from"] == [
        "https://maps.example.com/canonical.map.json"
    ]
    # A save-as is a new document: the parent's canonical URL is not its own.
    assert not any(link["rel"] == "self" for link in links)
    assert any("canonical URL" in note for note in notes)


def test_an_existing_derived_from_link_to_the_parent_is_not_duplicated():
    parent = "https://maps.example.com/parent.map.json"
    read = document({"links": [{"rel": "derived_from", "href": parent}]}, parent)
    written, _notes = export_build(draft_of(read))
    assert [link["href"] for link in written["links"] if link["rel"] == "derived_from"] == [parent]


def test_a_derived_from_link_to_another_document_is_kept_alongside_the_parents():
    grandparent = {"rel": "derived_from", "href": "https://maps.example.com/grandparent.map.json"}
    read = document({"links": [grandparent]}, "https://maps.example.com/parent.map.json")
    written, _notes = export_build(draft_of(read))
    hrefs = [link["href"] for link in written["links"] if link["rel"] == "derived_from"]
    assert hrefs == [
        "https://maps.example.com/grandparent.map.json",
        "https://maps.example.com/parent.map.json",
    ]


def test_a_document_opened_from_a_local_file_records_no_parent():
    # A published fork cannot cite a path on this machine as its parent.
    read = document({}, "/maps/local.map.json")
    written, _notes = export_build(draft_of(read))
    assert "links" not in written
