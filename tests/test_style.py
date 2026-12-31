from __future__ import annotations

from qgis_cng_map.core.style import applicable, convert, filter_expression, merge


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
