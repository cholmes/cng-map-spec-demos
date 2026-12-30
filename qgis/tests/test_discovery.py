"""Looking a source up in a tile service's href index, against a canned shard."""

from __future__ import annotations

import hashlib

from qgis_cng_map.core.discovery import (
    SERVICE,
    candidate_hrefs,
    deliveries,
    looks_up,
    shard_name,
    shard_url,
)
from qgis_cng_map.core.document import Source

ARCHIVE = "https://data.source.coop/cholmes/portolan-nl/cbs/bbg2017.pmtiles"
MOSAIC = "https://data.source.coop/epoch/forest-typology-2020/v1/items.parquet"
# One shard as the service writes it, cut down to the entries these tests use.
SHARD = {
    "schema": 1,
    "by_href": {ARCHIVE: ["portolan-nl/bestand_bodemgebruik_2017"]},
    "by_raster_href": {
        MOSAIC: [
            {
                "asset_key": "data",
                "id": "epoch-forest-typology-2020/v1/mosaic/data",
                "kind": "cog-mosaic",
                "presets": ["primary-forest", "plantation-forest"],
            }
        ]
    },
}


def test_the_shard_is_the_first_two_hex_of_the_sha256_of_the_url():
    assert shard_name(ARCHIVE) == hashlib.sha256(ARCHIVE.encode()).hexdigest()[:2]
    assert shard_url(ARCHIVE) == f"{SERVICE}/lookup/{shard_name(ARCHIVE)}.json"
    assert shard_url(ARCHIVE, "https://tiles.example.com/").startswith(
        "https://tiles.example.com/lookup/"
    )


def test_a_url_is_looked_up_as_written_first():
    assert candidate_hrefs(ARCHIVE)[0] == ARCHIVE
    assert candidate_hrefs("https://elsewhere.example.com/a.pmtiles") == [
        "https://elsewhere.example.com/a.pmtiles"
    ]


def test_a_query_string_is_dropped_on_the_second_try():
    assert candidate_hrefs(f"{ARCHIVE}?v=2")[:2] == [f"{ARCHIVE}?v=2", ARCHIVE]


def test_both_spellings_of_a_source_cooperative_object_are_tried():
    s3 = "s3://cholmes/portolan-nl/cbs/bbg2017.pmtiles"
    assert candidate_hrefs(s3) == [
        s3,
        "https://data.source.coop/cholmes/portolan-nl/cbs/bbg2017.pmtiles",
    ]
    assert (
        candidate_hrefs("https://data.source.coop/cholmes/a.pmtiles")[1] == "s3://cholmes/a.pmtiles"
    )


def test_a_vector_hit_becomes_an_xyz_mvt_delivery():
    found = deliveries(ARCHIVE, SHARD)
    assert len(found) == 1
    assert found[0].source.type == "xyz"
    assert found[0].source.href == (
        f"{SERVICE}/vector/portolan-nl/bestand_bodemgebruik_2017/{{z}}/{{x}}/{{y}}.mvt"
    )
    assert found[0].source.get("format") == "mvt"
    assert found[0].identifier == "portolan-nl/bestand_bodemgebruik_2017"
    assert "tiles.portolan-sdi.org" in found[0].label


def test_a_raster_hit_becomes_a_png_delivery_of_its_first_preset():
    found = deliveries(MOSAIC, SHARD)
    assert len(found) == 1
    assert found[0].source.href == (
        f"{SERVICE}/raster/epoch-forest-typology-2020/v1/mosaic/data/primary-forest"
        "/{z}/{x}/{y}.png"
    )
    assert "primary-forest" in found[0].identifier


def test_a_url_the_index_does_not_hold_finds_nothing():
    assert deliveries("https://elsewhere.example.com/a.pmtiles", SHARD) == []
    assert deliveries(ARCHIVE, {}) == []
    assert deliveries(ARCHIVE, {"by_href": "not a mapping"}) == []


def test_the_s3_spelling_of_a_known_object_still_hits():
    found = deliveries("s3://cholmes/portolan-nl/cbs/bbg2017.pmtiles", SHARD)
    assert len(found) == 1
    assert found[0].identifier == "portolan-nl/bestand_bodemgebruik_2017"


def test_only_file_backed_sources_are_looked_up():
    assert looks_up(Source(type="pmtiles", href="https://e.com/a.pmtiles"))
    assert looks_up(Source(type="geoparquet", href="https://e.com/a.parquet"))
    assert not looks_up(Source(type="xyz", href="https://e.com/{z}/{x}/{y}.png"))
    assert not looks_up(Source(type="wms", href="https://e.com/wms"))
    assert not looks_up(Source(type="geojson"))


def test_the_discovered_delivery_is_not_marked_in_the_document():
    # Nothing non-standard rides in the written Source Object.
    found = deliveries(ARCHIVE, SHARD)[0]
    assert set(found.source.as_dict()) == {"type", "href", "format"}
