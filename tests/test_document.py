from __future__ import annotations

import json
from pathlib import Path

import pytest

from qgis_cng_map.core.document import DocumentError, bbox_2d, parse
from qgis_cng_map.core.plan import build

EXAMPLES = Path(__file__).parent / "examples"


def example(name: str) -> str:
    return (EXAMPLES / name).read_text(encoding="utf-8")


def test_parses_the_simple_example():
    document = parse(example("simple.map.json"))
    assert document.title == "Coffee in the East Village"
    assert document.basemap is not None
    assert document.basemap.source.type == "maplibre-style"
    assert len(document.layers) == 1
    layer = document.layers[0]
    assert layer.source.type == "pmtiles"
    assert layer.source.get("source_layers") == ["shops"]
    assert layer.style is not None
    assert layer.style.layers[0]["type"] == "circle"
    assert layer.popup is not None
    assert layer.popup.attributes == ("name", "roaster", "opened")
    assert document.link("self") == "https://maps.example.com/coffee-east-village.map.json"


def test_parses_the_remix_example():
    document = parse(example("remix.map.json"))
    assert [layer.id for layer in document.layers] == [
        "flood-aug-15",
        "flood-aug-22",
        "fields",
    ]
    assert document.groups[0].exclusive
    assert document.layers[1].visible is False
    assert document.extent is not None
    assert document.extent.maxzoom == 16
    assert document.layers[2].minzoom == 11


def test_unknown_fields_are_ignored():
    raw = json.loads(example("simple.map.json"))
    raw["someFutureField"] = {"a": 1}
    raw["layers"][0]["anotherOne"] = True
    document = parse(json.dumps(raw))
    assert document.title == "Coffee in the East Village"


def test_relative_references_resolve_against_the_self_link():
    raw = json.dumps(
        {
            "map_version": "0.1.0",
            "type": "Map",
            "title": "Relative",
            "layers": [
                {
                    "id": "a",
                    "source": {"type": "geojson", "href": "data/a.geojson"},
                    "style": {"href": "styles/a.json"},
                }
            ],
            "links": [{"href": "https://example.com/maps/a.map.json", "rel": "self"}],
        }
    )
    document = parse(raw, "https://other.example.com/x.map.json")
    assert document.layers[0].source.href == "https://example.com/maps/data/a.geojson"
    assert document.layers[0].style is not None
    assert document.layers[0].style.href == "https://example.com/maps/styles/a.json"


@pytest.mark.parametrize(
    "raw",
    [
        '{"type": "Map", "title": "no version"}',
        '{"map_version": "0.1.0", "title": "no type"}',
        '{"map_version": "0.1.0", "type": "Map"}',
        '{"map_version": "0.1.0", "type": "Map", "title": "t", "layers": [{"id": "a"}]}',
        "[]",
        "not json",
    ],
)
def test_rejects_a_document_that_is_not_a_map(raw):
    with pytest.raises(DocumentError):
        parse(raw)


def test_bbox_of_six_numbers_drops_the_height():
    assert bbox_2d((1.0, 2.0, 10.0, 3.0, 4.0, 20.0)) == (1.0, 2.0, 3.0, 4.0)
    assert bbox_2d(None) is None
    assert bbox_2d((1.0, 2.0)) is None


def test_the_plan_orders_the_basemap_first():
    plan = build(parse(example("simple.map.json")))
    assert plan.entries[0].basemap is True
    assert [entry.layer.id for entry in plan.entries] == ["basemap", "coffee-shops"]


def test_an_exclusive_group_shows_only_its_last_visible_member():
    raw = json.loads(example("remix.map.json"))
    raw["layers"][1]["visible"] = True
    plan = build(parse(json.dumps(raw)))
    visible = {entry.layer.id: entry.visible for entry in plan.entries}
    assert visible["flood-aug-15"] is False
    assert visible["flood-aug-22"] is True


def test_an_unknown_source_type_is_skipped_not_fatal():
    raw = json.loads(example("simple.map.json"))
    raw["layers"][0]["source"] = {"type": "future-format", "href": "https://example.com/x"}
    plan = build(parse(json.dumps(raw)))
    assert plan.entries[1].supported is False
    assert "future-format" in plan.entries[1].notes[0]


def test_the_reference_latitude_comes_from_the_view():
    plan = build(parse(example("remix.map.json")))
    assert plan.latitude == pytest.approx(48.2)


def test_a_thumbnail_resolves_unless_it_is_a_data_uri():
    body = {"map_version": "0.1.0", "type": "Map", "title": "t", "thumbnail": "thumb.png"}
    assert parse(json.dumps(body), "https://e.com/m/a.map.json").thumbnail == (
        "https://e.com/m/thumb.png"
    )
    body["thumbnail"] = "data:image/png;base64,AAAA"
    assert parse(json.dumps(body), "https://e.com/m/a.map.json").thumbnail == (
        "data:image/png;base64,AAAA"
    )
    body.pop("thumbnail")
    assert parse(json.dumps(body)).thumbnail is None


def test_a_source_writes_itself_back_with_its_alternates():
    document = parse(
        json.dumps(
            {
                "map_version": "0.1.0",
                "type": "Map",
                "title": "t",
                "layers": [
                    {
                        "id": "a",
                        "source": {
                            "type": "pmtiles",
                            "href": "https://e.com/a.pmtiles",
                            "data_type": "vector",
                            "alternates": [
                                {
                                    "type": "xyz",
                                    "href": "https://t/{z}/{x}/{y}.mvt",
                                    "format": "mvt",
                                }
                            ],
                        },
                    }
                ],
            }
        )
    )
    assert document.layers[0].source.as_dict() == {
        "type": "pmtiles",
        "href": "https://e.com/a.pmtiles",
        "data_type": "vector",
        "alternates": [{"type": "xyz", "href": "https://t/{z}/{x}/{y}.mvt", "format": "mvt"}],
    }
