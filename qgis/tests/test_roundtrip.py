"""Round-trip the spec's examples and record exactly what each direction loses."""

from __future__ import annotations

from pathlib import Path

import pytest

from qgis_cng_map.core.document import parse
from qgis_cng_map.core.export import build as export_build
from tests.simulate import draft_of

EXAMPLES = Path(__file__).parent / "examples"


def round_trip(name: str):
    original = parse((EXAMPLES / name).read_text(encoding="utf-8"))
    document, notes = export_build(draft_of(original))
    return original, document, notes


def test_the_simple_example_keeps_its_shape():
    original, document, _notes = round_trip("simple.map.json")
    assert document["type"] == "Map"
    assert document["title"] == original.title
    assert document["view"]["zoom"] == original.view.zoom
    assert document["view"]["center"] == [-73.985, 40.727]
    # The basemap is a maplibre-style source, which QGIS cannot hold as one
    # layer, so the round trip drops it.
    assert "basemap" not in document
    assert [layer["id"] for layer in document["layers"]] == ["coffee-shops"]


def test_the_simple_example_keeps_its_source_and_its_circle_style():
    _original, document, _notes = round_trip("simple.map.json")
    layer = document["layers"][0]
    assert layer["source"]["type"] == "pmtiles"
    assert layer["source"]["href"] == "https://data.example.com/nyc/coffee.pmtiles"
    paint = layer["style"]["layers"][0]["paint"]
    assert paint["circle-color"] == "#D9664E"
    assert paint["circle-radius"] == 6
    assert paint["circle-stroke-color"] == "#ffffff"


@pytest.mark.parametrize("field", ["popup", "legend", "provenance"])
def test_the_layer_fields_qgis_holds_no_state_for_ride_along(field):
    original, document, notes = round_trip("simple.map.json")
    layer = next(item for item in original.layers if item.id == "coffee-shops")
    written = document["layers"][0]
    if getattr(layer, field, None) is None:
        pytest.skip(f"the example carries no {field}")
    assert field in written
    # The export says so rather than letting the reader believe QGIS showed it.
    assert any(field in note for note in notes)


@pytest.mark.parametrize("field", ["keywords", "license", "id", "links"])
def test_the_map_fields_qgis_holds_no_state_for_ride_along(field):
    original, document, _notes = round_trip("simple.map.json")
    if not getattr(original, field, None):
        pytest.skip(f"the example carries no {field}")
    assert field in document




def test_the_remix_example_keeps_its_groups_and_zoom_limits():
    _original, document, _notes = round_trip("remix.map.json")
    assert document["groups"] == [
        {"id": "flood", "title": "Flood extent", "visibility_mode": "exclusive"}
    ]
    fields = next(layer for layer in document["layers"] if layer["id"] == "fields")
    assert fields["minzoom"] == 11
    assert "group" not in fields
    flood = next(layer for layer in document["layers"] if layer["id"] == "flood-aug-15")
    assert flood["group"] == "flood"
    assert flood["opacity"] == 0.7
    assert (
        next(layer for layer in document["layers"] if layer["id"] == "flood-aug-22")["visible"]
        is False
    )


def test_the_remix_example_keeps_the_cog_render_parameters():
    # The whole Source Object rides along (SOURCE_JSON in QGIS), so the
    # type-specific render parameters survive the round trip.
    _original, document, _notes = round_trip("remix.map.json")
    flood = next(layer for layer in document["layers"] if layer["id"] == "flood-aug-15")
    assert flood["source"]["type"] == "cog"
    assert flood["source"]["colormap_name"] == "blues"
    assert flood["source"]["rescale"] == [[0, 1]]


def test_the_remix_example_keeps_tracking_its_referenced_stylesheet():
    original, document, _notes = round_trip("remix.map.json")
    fields_in = next(layer for layer in original.layers if layer.id == "fields")
    assert fields_in.style is not None
    assert fields_in.style.href is not None
    fields_out = next(layer for layer in document["layers"] if layer["id"] == "fields")
    # The reference survives, so a cataloged layer goes on tracking its
    # catalog rather than having the publisher's stylesheet inlined and
    # thrown away. Nothing fetched it here, so there is no override to write.
    assert fields_out["style"] == {"href": fields_in.style.href}


def test_the_extent_survives_with_its_zoom_range():
    _original, document, _notes = round_trip("remix.map.json")
    assert document["extent"] == {"bbox": [9.0, 47.7, 10.5, 48.7], "zoom_range": [7.0, 16.0]}
