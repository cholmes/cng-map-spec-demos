"""The extensions declaration: detected on export, checked on open."""

from __future__ import annotations

import json

from qgis_cng_map.core import extensions
from qgis_cng_map.core.document import parse
from qgis_cng_map.core.export import build as export_build
from qgis_cng_map.core.plan import build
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


def exported(read):
    written, _notes = export_build(draft_of(read))
    return written


# --- detection on export ------------------------------------------------------


def test_a_plain_document_declares_no_extensions():
    assert "extensions" not in exported(layer_document({}))


def test_each_official_extension_is_detected_by_its_fields():
    cases = {
        "styles": layer_document(
            {"style": {"layers": [{"id": "s", "type": "fill", "paint": {"fill-color": "#f00"}}]}}
        ),
        "legends": layer_document(
            {"legend": {"entries": [{"label": "x", "symbol": {"type": "fill", "color": "#f00"}}]}}
        ),
        "popups": layer_document({"popup": {"attributes": ["name"]}}),
        "groups": layer_document({"group": "g"}, groups=[{"id": "g", "title": "G"}]),
        "projections": layer_document({}, projection="EPSG:4326"),
        "provenance": layer_document({"provenance": {"href": "https://cat.example.com/i.json"}}),
        "alternates": layer_document(
            {"source": {**FGB, "alternates": [{"type": "geojson", "href": "https://x/a.json"}]}}
        ),
        "ogc-services": layer_document(
            {"source": {"type": "wms", "href": "https://x/wms", "layers": "a"}}
        ),
        "controls": layer_document({}, interaction={"scroll_zoom": False}),
    }
    for name, read in cases.items():
        declared = exported(read).get("extensions", [])
        assert extensions.identifier(name) in declared, name


def test_ogc_services_is_detected_on_an_alternate_delivery():
    read = layer_document(
        {"source": {**FGB, "alternates": [{"type": "wms", "href": "https://x/wms"}]}}
    )
    declared = exported(read)["extensions"]
    assert extensions.identifier("ogc-services") in declared
    assert extensions.identifier("alternates") in declared


def test_a_documents_own_entries_are_kept_and_not_duplicated():
    vendor = "https://example.com/vendor/schema.json"
    read = layer_document(
        {"popup": {"attributes": ["name"]}},
        extensions=[vendor, extensions.identifier("popups")],
    )
    declared = exported(read)["extensions"]
    assert declared[0] == vendor
    assert declared.count(extensions.identifier("popups")) == 1


def test_derived_from_links_declare_provenance():
    read = layer_document(
        {}, links=[{"rel": "derived_from", "href": "https://maps.example.com/parent.map.json"}]
    )
    assert extensions.identifier("provenance") in exported(read)["extensions"]


# --- the open-time report -----------------------------------------------------


def test_an_unknown_extension_gets_a_map_level_note():
    vendor = "https://example.com/vendor/schema.json"
    plan = build(layer_document({}, extensions=[vendor]))
    assert any(vendor in note and "does not implement" in note for note in plan.notes)


def test_the_supported_extensions_get_no_note():
    plan = build(layer_document({}, extensions=sorted(extensions.SUPPORTED)))
    assert not any("does not implement" in note for note in plan.notes)
