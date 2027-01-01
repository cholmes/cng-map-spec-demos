from __future__ import annotations

from qgis_cng_map.core.labels import font, properties, readable, repair, text_size

# The shape every Protomaps name label takes: a case over the scripts a
# feature carries, whose branches are formats over coalesced name properties.
PROTOMAPS_TEXT_FIELD = [
    "case",
    ["all", ["any", ["has", "name"], ["has", "pgf:name"]], ["!", ["has", "name2"]]],
    [
        "case",
        ["has", "script"],
        [
            "format",
            ["coalesce", ["get", "name:en"], ["get", "pgf:name"], ["get", "name"]],
            {},
            "\n",
            {},
            ["coalesce", ["get", "pgf:name"], ["get", "name"]],
            {
                "text-font": [
                    "case",
                    ["==", ["get", "script"], "Devanagari"],
                    ["literal", ["Noto Sans Devanagari Regular v1"]],
                    ["literal", ["Nunito Regular"]],
                ]
            },
        ],
        ["get", "name:en"],
    ],
    ["format", ["coalesce", ["get", "name:en"], ["get", "name2"]], {}],
]


def symbol_layer(**layout):
    return {
        "id": "places_locality",
        "type": "symbol",
        "source": "protomaps",
        "source-layer": "places",
        "layout": {"text-field": PROTOMAPS_TEXT_FIELD, "text-size": 12, **layout},
        "paint": {"text-color": "#000000"},
    }


def test_a_plain_text_field_is_readable_and_left_alone():
    layers = [symbol_layer(**{"text-field": ["get", "name"]})]
    repaired, notes = repair(layers)
    assert repaired == layers
    assert notes == []


def test_a_coalesce_text_field_is_readable():
    assert readable(["coalesce", ["get", "name:en"], ["get", "name"]])
    assert readable("{name}")
    assert not readable(["format", ["get", "name"], {}])
    assert not readable(["case", ["has", "name"], ["get", "name"], ""])
    assert not readable(["coalesce", ["get", "name"], ["format", ["get", "name2"], {}]])


def test_a_format_in_a_case_becomes_a_coalesce_over_its_name_properties():
    repaired, notes = repair([symbol_layer()])
    assert repaired[0]["layout"]["text-field"] == [
        "coalesce",
        ["get", "name:en"],
        ["get", "pgf:name"],
        ["get", "name"],
        ["get", "name2"],
    ]
    assert len(notes) == 1
    assert "places_locality" in notes[0]


def test_one_property_needs_no_coalesce():
    layer = symbol_layer(**{"text-field": ["format", ["coalesce", ["get", "name:en"]], {}]})
    repaired, _ = repair([layer])
    assert repaired[0]["layout"]["text-field"] == ["get", "name:en"]


def test_a_property_read_only_by_a_test_is_not_label_text():
    # script and population_rank are read by the conditions and by a format
    # option, never to spell the label.
    assert "script" not in properties(PROTOMAPS_TEXT_FIELD)
    assert properties(["case", ["has", "ref"], ["get", "ref"], ["get", "name"]]) == ("ref", "name")


def test_a_text_field_that_reads_no_property_is_reported_not_rewritten():
    layer = symbol_layer(**{"text-field": ["format", "a constant", {}]})
    repaired, notes = repair([layer])
    assert repaired[0]["layout"]["text-field"] == ["format", "a constant", {}]
    assert any("no property" in note for note in notes)


def test_a_non_symbol_layer_is_untouched():
    layers = [{"id": "water", "type": "fill", "paint": {"fill-color": "#fff"}}]
    repaired, notes = repair(layers)
    assert repaired == layers
    assert notes == []


def test_a_font_chosen_by_expression_becomes_the_first_font_it_names():
    layer = symbol_layer(
        **{
            "text-font": [
                "case",
                ["<=", ["get", "min_zoom"], 5],
                ["literal", ["Nunito Medium"]],
                ["literal", ["Nunito Regular"]],
            ]
        }
    )
    repaired, notes = repair([layer])
    assert repaired[0]["layout"]["text-font"] == ["Nunito Medium"]
    assert any("font by expression" in note for note in notes)


def test_a_plain_font_list_is_left_alone():
    assert font(["Nunito Italic"]) is None
    assert font(None) is None


def test_the_smallest_size_a_text_size_names_skips_the_zoom_of_each_stop():
    layout = {
        "text-size": [
            "interpolate",
            ["linear"],
            ["zoom"],
            2,
            ["case", ["<", ["get", "population_rank"], 10], 8, 12],
            6,
            ["case", ["<", ["get", "population_rank"], 8], 10, 18],
        ]
    }
    assert text_size(layout) == 8


def test_a_text_size_with_no_number_has_no_stand_in():
    assert text_size({"text-size": ["get", "size"]}) is None
    assert text_size({}) is None
    assert text_size(None) is None


def test_a_step_text_size_reads_its_values_not_its_stops():
    assert text_size({"text-size": ["step", ["zoom"], 14, 6, 20]}) == 14
