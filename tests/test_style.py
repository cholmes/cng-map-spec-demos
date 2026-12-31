from __future__ import annotations

from qgis_cng_map.core.style import (
    applicable,
    colour_expression,
    convert,
    filter_expression,
    merge,
)


def circle_layer(**paint):
    return {
        "id": "dots",
        "type": "circle",
        "source-layer": "shops",
        "paint": {"circle-color": "#D9664E", "circle-radius": 6, **paint},
    }


def test_a_constant_circle_becomes_one_symbol():
    result = convert([circle_layer(**{"circle-stroke-color": "#fff", "circle-stroke-width": 1.5})])
    assert result.renderer is not None
    assert result.renderer.kind == "single"
    assert result.renderer.symbol.color == "#D9664E"
    assert result.renderer.symbol.size == 6
    assert result.renderer.symbol.outline_color == "#fff"
    assert result.notes == []


def test_a_match_expression_becomes_categories():
    result = convert(
        [
            circle_layer(
                **{
                    "circle-color": [
                        "match",
                        ["get", "roaster"],
                        "a",
                        "#ff0000",
                        ["b", "c"],
                        "#00ff00",
                        "#cccccc",
                    ]
                }
            )
        ]
    )
    assert result.renderer is not None
    assert result.renderer.kind == "categorized"
    assert result.renderer.attribute == "roaster"
    assert [category.value for category in result.renderer.categories] == ["a", "b", "c"]
    assert result.renderer.symbol.color == "#cccccc"


def test_a_step_expression_becomes_graduated_classes():
    result = convert(
        [
            {
                "id": "fills",
                "type": "fill",
                "paint": {
                    "fill-color": [
                        "step",
                        ["get", "area_ha"],
                        "#eeeeee",
                        10,
                        "#999999",
                        100,
                        "#333333",
                    ]
                },
            }
        ]
    )
    assert result.renderer is not None
    assert result.renderer.kind == "graduated"
    assert [(item.lower, item.upper) for item in result.renderer.ranges] == [
        (None, 10.0),
        (10.0, 100.0),
        (100.0, None),
    ]


def test_an_interpolate_expression_falls_back_and_is_reported():
    result = convert(
        [circle_layer(**{"circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 2, 16, 12]})]
    )
    assert result.renderer is not None
    assert result.renderer.symbol.size == 2
    assert any("interpolate" in note for note in result.notes)


def test_a_data_driven_colour_that_is_not_match_or_step_is_reported():
    result = convert([circle_layer(**{"circle-color": ["get", "colour"]})])
    assert result.renderer is not None
    assert result.renderer.kind == "single"
    assert any("circle-color" in note for note in result.notes)


def test_only_the_first_drawable_layer_is_applied():
    result = convert([circle_layer(), {"id": "second", "type": "line", "paint": {}}])
    assert result.renderer is not None
    assert result.renderer.symbol.geometry == "point"
    assert any("only" in note for note in result.dropped)


def test_a_geometry_hint_picks_the_matching_layer():
    result = convert(
        [circle_layer(), {"id": "second", "type": "line", "paint": {"line-color": "#123456"}}],
        geometry_hint="line",
    )
    assert result.renderer is not None
    assert result.renderer.symbol.color == "#123456"


def test_a_hidden_layer_is_reported_and_not_drawn():
    result = convert([{**circle_layer(), "layout": {"visibility": "none"}}])
    assert result.renderer is None
    assert any("visibility is none" in note for note in result.dropped)


def test_inline_layers_merge_patch_a_referenced_style_by_id():
    reference = [
        {"id": "a", "type": "fill"},
        {
            "id": "b",
            "type": "line",
            "layout": {"line-cap": "round"},
            "paint": {"line-color": "#fff", "line-width": 3, "line-blur": 1},
        },
    ]
    inline = (
        {"id": "b", "paint": {"line-color": "#000", "line-blur": None}},
        {"id": "c", "type": "circle"},
    )
    merged = merge(reference, inline)
    # An override naming an id the referenced style lacks is ignored, not
    # appended: an override is a statement about something that exists.
    assert [layer["id"] for layer in merged] == ["a", "b"]
    # The patch merges property by property, so everything else survives.
    assert merged[1]["paint"]["line-color"] == "#000"
    assert merged[1]["paint"]["line-width"] == 3
    assert merged[1]["layout"] == {"line-cap": "round"}
    # An explicit null deletes the member it names, per RFC 7396.
    assert "line-blur" not in merged[1]["paint"]
    # The referenced style is not mutated.
    assert reference[1]["paint"]["line-color"] == "#fff"


def test_an_array_in_a_patch_replaces_rather_than_merges():
    reference = [{"id": "a", "type": "line", "paint": {"line-dasharray": [2, 2, 6]}}]
    merged = merge(reference, ({"id": "a", "paint": {"line-dasharray": [1, 1]}},))
    assert merged[0]["paint"]["line-dasharray"] == [1, 1]


def test_inline_layers_with_no_referenced_style_are_the_style():
    inline = ({"id": "a", "type": "fill"}, {"id": "b", "type": "line"})
    assert [layer["id"] for layer in merge([], inline)] == ["a", "b"]


def test_binding_keeps_only_the_declared_source_layers_of_a_tiled_source():
    layers = [circle_layer(), {"id": "other", "type": "line", "source-layer": "roads"}]
    kept = applicable(layers, ("shops",), tiled=True)
    assert [layer["id"] for layer in kept] == ["dots"]
    # A file source ignores source-layer entirely.
    assert len(applicable(layers, (), tiled=False)) == 2


def test_a_style_layer_naming_no_source_layer_is_kept_under_a_restriction():
    # The spec: source_layers restricts which of the data's layers are in
    # play, not that a style layer must name one — an unbound layer is the
    # one that loses the map.
    layers = [circle_layer(), {"id": "backdrop", "type": "line"}]
    kept = applicable(layers, ("shops",), tiled=True)
    assert [layer["id"] for layer in kept] == ["dots", "backdrop"]


def test_labels_come_from_a_text_field():
    result = convert(
        [{"id": "labels", "type": "symbol", "layout": {"text-field": ["get", "name"]}}]
    )
    assert result.label_field == "name"


def test_simple_filters_become_qgis_expressions():
    assert filter_expression(["==", ["get", "kind"], "cafe"]) == "\"kind\" = 'cafe'"
    assert filter_expression([">", ["get", "area"], 5]) == '"area" > 5'
    assert (
        filter_expression(["all", ["==", ["get", "a"], 1], ["!=", ["get", "b"], "x"]])
        == '("a" = 1 AND "b" <> \'x\')'
    )
    assert filter_expression(["in", ["get", "k"], "a", "b"]) == "\"k\" IN ('a', 'b')"
    assert filter_expression(["has", "name"]) == '"name" IS NOT NULL'


def test_an_unconvertible_filter_is_reported():
    result = convert([{**circle_layer(), "filter": ["within", {"type": "Polygon"}]}])
    assert any("filter" in note for note in result.notes)


# The hurricane-melissa sample's damage layer: a fill whose colour MapLibre
# interpolates over a feature property. QGIS's own MapBox GL converter leaves
# such a layer transparent with no data-defined colour, so the tiled layer
# drew nothing until the plugin wrote the expression itself.
DAMAGE_FILL = [
    "interpolate",
    ["linear"],
    ["get", "share_damaged"],
    0,
    "#fff5eb",
    0.5,
    "#f16913",
    1,
    "#7f2704",
]


def test_an_interpolated_colour_becomes_a_qgis_expression():
    driven = colour_expression(DAMAGE_FILL)
    assert driven is not None
    assert driven.attribute == "share_damaged"
    assert driven.base == "#fff5eb"
    assert driven.note is None
    assert driven.expression == (
        'CASE WHEN to_real("share_damaged") IS NULL THEN NULL '
        "WHEN to_real(\"share_damaged\") <= 0 THEN '#fff5eb' "
        'WHEN to_real("share_damaged") < 0.5 THEN '
        "color_mix_rgb('#fff5eb', '#f16913', (to_real(\"share_damaged\") - 0) / 0.5) "
        'WHEN to_real("share_damaged") < 1 THEN '
        "color_mix_rgb('#f16913', '#7f2704', (to_real(\"share_damaged\") - 0.5) / 0.5) "
        "ELSE '#7f2704' END"
    )


def test_a_stepped_colour_over_a_cast_property_becomes_an_expression():
    driven = colour_expression(
        ["step", ["to-number", ["get", "RADII"]], "#f9d976", 50, "#f08c42", 64, "#d7263d"]
    )
    assert driven is not None
    assert driven.attribute == "RADII"
    assert driven.expression == (
        'CASE WHEN to_real("RADII") IS NULL THEN NULL '
        "WHEN to_real(\"RADII\") < 50 THEN '#f9d976' "
        "WHEN to_real(\"RADII\") < 64 THEN '#f08c42' "
        "ELSE '#d7263d' END"
    )


def test_a_matched_colour_becomes_an_expression():
    driven = colour_expression(["match", ["get", "kind"], "cafe", "#ff0000", "#cccccc"])
    assert driven is not None
    assert driven.expression == ("CASE WHEN \"kind\" = 'cafe' THEN '#ff0000' ELSE '#cccccc' END")


def test_a_non_linear_interpolation_is_reported_as_drawn_linearly():
    driven = colour_expression(
        ["interpolate", ["exponential", 2], ["get", "x"], 0, "#000000", 1, "#ffffff"]
    )
    assert driven is not None
    assert driven.note is not None and "linear" in driven.note


def test_a_colour_that_is_not_data_driven_has_no_expression():
    assert colour_expression("#ff0000") is None
    assert colour_expression(["interpolate", ["linear"], ["zoom"], 4, "#000", 10, "#fff"]) is None
    assert colour_expression(["step", ["get", "x"], 1, 5, 2]) is None


def test_a_step_over_a_cast_property_still_becomes_graduated_classes():
    result = convert(
        [
            circle_layer(
                **{"circle-color": ["step", ["to-number", ["get", "cups"]], "#eee", 20, "#999"]}
            )
        ]
    )
    assert result.renderer is not None
    assert result.renderer.kind == "graduated"
    assert result.renderer.attribute == "cups"


# The us-county-income sample's choropleth: a step whose input reads the
# property through a coalesce, which gives 0 where a county has no income
# figure. The coalesce hid the property, so the colour fell back to the
# constant #3388ff and every county drew solid blue.
INCOME_FILL = {
    "id": "income-fill",
    "type": "fill",
    "source-layer": "counties",
    "paint": {
        "fill-color": [
            "step",
            ["coalesce", ["to-number", ["get", "median_hh_income"]], 0],
            "#ffffcc",
            35000,
            "#c7e9b4",
            50000,
            "#7fcdbb",
            65000,
            "#41b6c4",
            85000,
            "#2c7fb8",
            110000,
            "#253494",
        ],
        "fill-opacity": 0.9,
    },
}


def test_a_step_over_a_coalesced_property_becomes_graduated_classes():
    result = convert([INCOME_FILL], geometry_hint="fill")
    assert result.renderer is not None
    assert result.renderer.kind == "graduated"
    assert result.renderer.attribute == "median_hh_income"
    assert [item.symbol.color for item in result.renderer.ranges] == [
        "#ffffcc",
        "#c7e9b4",
        "#7fcdbb",
        "#41b6c4",
        "#2c7fb8",
        "#253494",
    ]
    assert [(item.lower, item.upper) for item in result.renderer.ranges] == [
        (None, 35000.0),
        (35000.0, 50000.0),
        (50000.0, 65000.0),
        (65000.0, 85000.0),
        (85000.0, 110000.0),
        (110000.0, None),
    ]
    assert not any("fill-color" in note for note in result.notes)


def test_a_coalesced_input_reports_the_stand_in_a_renderer_cannot_class():
    result = convert([INCOME_FILL], geometry_hint="fill")
    assert any("coalesce giving 0" in note for note in result.notes)


def test_a_coalesced_input_supplies_its_stand_in_to_the_colour_expression():
    driven = colour_expression(INCOME_FILL["paint"]["fill-color"])
    assert driven is not None
    assert driven.attribute == "median_hh_income"
    assert driven.base == "#ffffcc"
    # The coalesce says what a county with no figure reads as, so the reader
    # supplies it rather than guarding the colour with NULL.
    assert driven.expression == (
        'CASE WHEN coalesce(to_real("median_hh_income"), 0) < 35000 THEN \'#ffffcc\' '
        'WHEN coalesce(to_real("median_hh_income"), 0) < 50000 THEN \'#c7e9b4\' '
        'WHEN coalesce(to_real("median_hh_income"), 0) < 65000 THEN \'#7fcdbb\' '
        'WHEN coalesce(to_real("median_hh_income"), 0) < 85000 THEN \'#41b6c4\' '
        'WHEN coalesce(to_real("median_hh_income"), 0) < 110000 THEN \'#2c7fb8\' '
        "ELSE '#253494' END"
    )


def test_an_interpolated_colour_over_a_coalesced_property_reads_the_property():
    driven = colour_expression(
        ["interpolate", ["linear"], ["coalesce", ["get", "share"], 0], 0, "#000000", 1, "#ffffff"]
    )
    assert driven is not None
    assert driven.attribute == "share"
    assert 'coalesce(to_real("share"), 0)' in driven.expression
    assert "IS NULL" not in driven.expression


def test_a_coalesce_over_no_property_is_still_not_data_driven():
    assert colour_expression(["step", ["coalesce", 1, 2], "#000000", 5, "#ffffff"]) is None
