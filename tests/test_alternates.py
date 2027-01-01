"""The spec's alternate deliveries, as this plugin ranks and picks them."""

from __future__ import annotations

import json

from qgis_cng_map.core.document import MapDocument, Source, parse
from qgis_cng_map.core.plan import (
    ALTERNATE,
    CANONICAL,
    DEGRADED,
    DISCOVERED,
    NATIVE,
    UNSUPPORTED,
    build,
    choose,
    quality,
    with_discovery,
)

PMTILES = {"type": "pmtiles", "href": "https://d.example.com/a.pmtiles", "data_type": "vector"}
XYZ_MVT = {"type": "xyz", "href": "https://tiles.example.com/a/{z}/{x}/{y}.mvt", "format": "mvt"}


def document(source: dict) -> MapDocument:
    return parse(
        json.dumps(
            {
                "map_version": "0.1.0",
                "type": "Map",
                "title": "alternates",
                "layers": [{"id": "a", "title": "A", "source": source}],
            }
        )
    )


def test_a_vector_pmtiles_archive_is_degraded_not_unsupported():
    rank, reason = quality(Source(type="pmtiles", href="x", extra={"data_type": "vector"}))
    assert rank == DEGRADED
    assert "PMTiles vector tile provider" in reason


def test_a_raster_pmtiles_archive_is_native():
    assert quality(Source(type="pmtiles", href="x", extra={"data_type": "raster"}))[0] == NATIVE


def test_a_pmtiles_archive_without_a_data_type_is_treated_as_vector():
    assert quality(Source(type="pmtiles", href="x"))[0] == DEGRADED


def test_tms_tiles_are_degraded():
    rank, reason = quality(Source(type="xyz", href="x", extra={"scheme": "tms"}))
    assert rank == DEGRADED
    assert "flipped" in reason


def test_an_xyz_alternate_wins_over_a_degraded_canonical_source():
    layer = document({**PMTILES, "alternates": [XYZ_MVT]}).layers[0]
    drawn, index, rank, _reason = choose(layer.source)
    assert (drawn.type, index, rank) == ("xyz", 1, NATIVE)


def test_the_canonical_source_wins_when_it_is_native():
    layer = document({**PMTILES, "data_type": "raster", "alternates": [XYZ_MVT]}).layers[0]
    drawn, index, _rank, _reason = choose(layer.source)
    assert (drawn.type, index) == ("pmtiles", 0)


def test_the_first_native_alternate_wins_in_the_authors_order():
    layer = document(
        {
            **PMTILES,
            "alternates": [
                {"type": "future-format", "href": "https://e.com/a"},
                XYZ_MVT,
                {"type": "wms", "href": "https://e.com/wms", "layers": ["a"]},
            ],
        }
    ).layers[0]
    drawn, index, _rank, _reason = choose(layer.source)
    assert (drawn.type, index) == ("xyz", 2)


def test_a_degraded_delivery_is_used_when_nothing_better_exists():
    layer = document(
        {**PMTILES, "alternates": [{"type": "future-format", "href": "https://e.com/a"}]}
    ).layers[0]
    drawn, index, rank, _reason = choose(layer.source)
    assert (drawn.type, index, rank) == ("pmtiles", 0, DEGRADED)


def test_a_layer_whose_every_delivery_is_unknown_is_skipped():
    layer = document(
        {
            "type": "future-format",
            "href": "https://e.com/a",
            "alternates": [{"type": "another-future-format", "href": "https://e.com/b"}],
        }
    ).layers[0]
    assert choose(layer.source)[2] == UNSUPPORTED


def test_the_plan_records_which_delivery_it_drew():
    entry = build(document({**PMTILES, "alternates": [XYZ_MVT]})).entries[0]
    assert (entry.delivery, entry.delivery_kind, entry.drawn.type) == (1, ALTERNATE, "xyz")
    assert entry.supported
    assert any("alternate delivery 1" in note for note in entry.notes)
    assert any("canonical" in note for note in entry.notes)


def test_the_plan_reports_a_degraded_canonical_delivery_with_no_alternate():
    entry = build(document(PMTILES)).entries[0]
    assert entry.delivery_kind == CANONICAL
    assert any("degraded in QGIS" in note for note in entry.notes)


def test_a_skipped_layer_names_the_alternates_it_could_not_read():
    entry = build(
        document(
            {
                "type": "future-format",
                "href": "https://e.com/a",
                "alternates": [{"type": "another", "href": "https://e.com/b"}],
            }
        )
    ).entries[0]
    assert entry.supported is False
    assert any("alternates (another)" in note for note in entry.notes)


def test_only_one_delivery_is_ever_drawn():
    plan = build(
        document(
            {**PMTILES, "alternates": [XYZ_MVT, {**XYZ_MVT, "href": "https://b/{z}/{x}/{y}.mvt"}]}
        )
    )
    assert len(plan.entries) == 1
    assert plan.entries[0].drawn.href == XYZ_MVT["href"]


def test_alternates_do_not_nest():
    layer = document({**PMTILES, "alternates": [{**XYZ_MVT, "alternates": [PMTILES]}]}).layers[0]
    assert layer.source.alternates[0].alternates == ()
    assert "alternates" not in layer.source.alternates[0].extra


def test_a_discovered_delivery_replaces_a_degraded_one():
    entry = build(document(PMTILES)).entries[0]
    found = Source(type="xyz", href="https://t/v/a/{z}/{x}/{y}.mvt", extra={"format": "mvt"})
    assert with_discovery(entry, found, "a/b on tiles.example.com") is True
    assert entry.delivery_kind == DISCOVERED
    assert entry.drawn is found
    assert entry.discovered is found
    assert any("discovered out of band" in note for note in entry.notes)


def test_a_discovered_delivery_never_replaces_the_documents_own_native_one():
    entry = build(document({**PMTILES, "alternates": [XYZ_MVT]})).entries[0]
    found = Source(type="xyz", href="https://t/v/a/{z}/{x}/{y}.mvt", extra={"format": "mvt"})
    assert with_discovery(entry, found, "a/b") is False
    assert entry.drawn.href == XYZ_MVT["href"]


def test_a_discovered_delivery_that_is_no_better_is_refused():
    entry = build(document(PMTILES)).entries[0]
    worse = Source(type="pmtiles", href="https://t/a.pmtiles", extra={"data_type": "vector"})
    assert with_discovery(entry, worse, "a/b") is False
    unknown = Source(type="future-format", href="https://t/a")
    assert with_discovery(entry, unknown, "a/b") is False


PORTOLAN_XYZ = {
    "type": "xyz",
    "href": "https://tiles.portolan-sdi.org/a/{z}/{x}/{y}.mvt",
    "format": "mvt",
}
PORTOLAN_TILEJSON = {"type": "tilejson", "href": "https://portolan-sdi.org/a/tiles.json"}
RASTER_PMTILES = {**PMTILES, "data_type": "raster"}


def test_a_portolan_xyz_alternate_beats_a_native_canonical_pmtiles():
    layer = document({**RASTER_PMTILES, "alternates": [PORTOLAN_XYZ]}).layers[0]
    drawn, index, rank, reason = choose(layer.source)
    assert (drawn.type, index, rank) == ("xyz", 1, NATIVE)
    assert "load fastest" in reason


def test_a_portolan_tilejson_alternate_beats_a_native_canonical_pmtiles():
    layer = document({**RASTER_PMTILES, "alternates": [PORTOLAN_TILEJSON]}).layers[0]
    drawn, index, rank, _reason = choose(layer.source)
    assert (drawn.type, index, rank) == ("tilejson", 1, NATIVE)


def test_a_non_portolan_tile_alternate_does_not_beat_a_native_canonical():
    layer = document({**RASTER_PMTILES, "alternates": [XYZ_MVT]}).layers[0]
    drawn, index, _rank, _reason = choose(layer.source)
    assert (drawn.type, index) == ("pmtiles", 0)


def test_a_lookalike_host_is_not_preferred():
    lookalikes = [
        "https://notportolan-sdi.org/a/{z}/{x}/{y}.mvt",
        "https://portolan-sdi.org.example.com/a/{z}/{x}/{y}.mvt",
    ]
    for href in lookalikes:
        layer = document({**RASTER_PMTILES, "alternates": [{**PORTOLAN_XYZ, "href": href}]}).layers[
            0
        ]
        assert choose(layer.source)[1] == 0


def test_a_portolan_pmtiles_delivery_is_not_a_fast_tile_service():
    portolan_pmtiles = {
        "type": "pmtiles",
        "href": "https://portolan-sdi.org/a.pmtiles",
        "data_type": "vector",
    }
    layer = document({**portolan_pmtiles, "alternates": [XYZ_MVT]}).layers[0]
    drawn, index, _rank, _reason = choose(layer.source)
    assert (drawn.type, index) == ("xyz", 1)


def test_the_first_portolan_delivery_wins_in_the_authors_order():
    layer = document({**RASTER_PMTILES, "alternates": [PORTOLAN_TILEJSON, PORTOLAN_XYZ]}).layers[0]
    drawn, index, _rank, _reason = choose(layer.source)
    assert (drawn.type, index) == ("tilejson", 1)


def test_a_portolan_canonical_tile_source_stays_canonical():
    layer = document({**PORTOLAN_XYZ, "alternates": [RASTER_PMTILES]}).layers[0]
    drawn, index, _rank, _reason = choose(layer.source)
    assert (drawn.type, index) == ("xyz", 0)


def test_a_degraded_portolan_delivery_is_still_loadable_so_still_preferred():
    flipped = {**PORTOLAN_XYZ, "scheme": "tms"}
    layer = document({**RASTER_PMTILES, "alternates": [flipped]}).layers[0]
    drawn, index, rank, _reason = choose(layer.source)
    assert (drawn.type, index, rank) == ("xyz", 1, DEGRADED)


def test_behavior_is_unchanged_without_a_portolan_delivery():
    layer = document({**PMTILES, "alternates": [XYZ_MVT]}).layers[0]
    drawn, index, rank, _reason = choose(layer.source)
    assert (drawn.type, index, rank) == ("xyz", 1, NATIVE)


def test_a_preferred_portolan_alternate_does_not_degrade_the_layer():
    entry = build(document({**RASTER_PMTILES, "alternates": [PORTOLAN_XYZ]})).entries[0]
    assert entry.supported
    assert (entry.delivery, entry.delivery_kind) == (1, ALTERNATE)
    assert not any("degraded in QGIS" in note for note in entry.notes)
    assert not any("approximated" in note for note in entry.notes)
    assert any("alternate delivery 1" in note for note in entry.notes)
