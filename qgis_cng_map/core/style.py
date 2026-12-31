"""Convert MapLibre style layers to a renderer the QGIS symbology can build.

The conversion is an honest subset. ``circle``, ``line`` and ``fill`` layers
with constant paint values become a single symbol; a ``match`` or ``step``
expression over one property becomes a categorised or graduated renderer;
anything else falls back to a constant and is written to the report.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from itertools import pairwise
from typing import Any

# MapLibre layer types this module can draw in QGIS.
DRAWABLE = ("circle", "line", "fill", "fill-extrusion", "symbol", "background", "raster", "heatmap")
# The geometry a QGIS symbol of each MapLibre layer type draws.
GEOMETRY = {
    "circle": "point",
    "symbol": "point",
    "line": "line",
    "fill": "fill",
    "fill-extrusion": "fill",
}
# The paint property carrying the main colour of each MapLibre layer type.
COLOUR_KEYS = {
    "circle": "circle-color",
    "line": "line-color",
    "fill": "fill-color",
    "fill-extrusion": "fill-extrusion-color",
}
# The reserved source name of a Layer Style, per the spec's profile.
DATA_SOURCE = "data"
DEFAULT_COLOR = "#3388ff"
DEFAULT_RADIUS = 5.0
DEFAULT_WIDTH = 1.0


@dataclass(frozen=True)
class Symbol:
    """One QGIS symbol: a point, a line, or a fill."""

    geometry: str
    color: str = DEFAULT_COLOR
    size: float = DEFAULT_RADIUS
    outline_color: str | None = None
    outline_width: float = 0.0
    dash: tuple[float, ...] = ()
    opacity: float = 1.0


@dataclass(frozen=True)
class Category:
    """One value of a categorised renderer."""

    value: Any
    symbol: Symbol
    label: str


@dataclass(frozen=True)
class Range:
    """One class of a graduated renderer. ``None`` is an open end."""

    lower: float | None
    upper: float | None
    symbol: Symbol
    label: str


@dataclass(frozen=True)
class Renderer:
    """What QGIS should draw: one symbol, categories, or graduated classes."""

    kind: str
    symbol: Symbol
    attribute: str | None = None
    categories: tuple[Category, ...] = ()
    ranges: tuple[Range, ...] = ()


@dataclass
class Conversion:
    """The result of converting one layer's style."""

    renderer: Renderer | None = None
    label_field: str | None = None
    subset: str | None = None
    # The id of the style layer the renderer came from, so an export can write
    # the symbology back as a patch of that layer rather than a new one.
    chosen_id: str | None = None
    notes: list[str] = field(default_factory=list)
    kept: list[str] = field(default_factory=list)
    dropped: list[str] = field(default_factory=list)


def merge(
    reference: list[dict[str, Any]], inline: tuple[dict[str, Any], ...]
) -> list[dict[str, Any]]:
    """Patch referenced style layers with inline ones, per the spec's rule.

    The patch is an RFC 7396 JSON Merge Patch keyed on each layer's ``id``:
    an inline layer merges into the referenced layer of the same id property
    by property, an explicit ``null`` member deletes the member it names, and
    arrays and scalars replace. An inline layer naming an id the referenced
    style does not contain is **ignored**, not appended — an override is a
    statement about something that exists. With no referenced style the
    inline layers are the style, so they are taken as written.
    """
    if not reference:
        return [dict(layer) for layer in inline]
    by_id = {str(layer.get("id")): index for index, layer in enumerate(reference)}
    merged = [dict(layer) for layer in reference]
    for layer in inline:
        index = by_id.get(str(layer.get("id")))
        if index is not None:
            merged[index] = merge_patch(merged[index], layer)
    return merged


def merge_patch(target: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    """Apply one RFC 7396 JSON Merge Patch to an object."""
    result = dict(target)
    for key, value in patch.items():
        if value is None:
            result.pop(key, None)
        elif isinstance(value, dict):
            current = result.get(key)
            result[key] = merge_patch(current if isinstance(current, dict) else {}, value)
        else:
            result[key] = value
    return result


def applicable(
    layers: list[dict[str, Any]],
    source_layers: tuple[str, ...] = (),
    *,
    tiled: bool = False,
) -> list[dict[str, Any]]:
    """Return the style layers that draw a source, per the spec's binding rules.

    For a tiled source only layers whose ``source-layer`` is in
    ``source_layers`` apply; an empty ``source_layers`` means the archive's
    layer names are unknown, so every layer applies. For a single set of
    features ``source-layer`` is ignored.
    """
    found = [layer for layer in layers if isinstance(layer, dict)]
    if tiled and source_layers:
        found = [
            layer
            for layer in found
            if layer.get("source-layer") in source_layers or "source-layer" not in layer
        ]
    return [layer for layer in found if layer.get("type") in DRAWABLE]


def convert(layers: list[dict[str, Any]], *, geometry_hint: str | None = None) -> Conversion:
    """Convert style layers to one QGIS renderer, and report what was lost.

    QGIS draws one renderer per layer, so the first drawable style layer wins
    and the rest are reported as dropped.
    """
    result = Conversion()
    drawable = [layer for layer in layers if layer.get("type") in GEOMETRY and _visible(layer)]
    hidden = [layer for layer in layers if not _visible(layer)]
    for layer in hidden:
        result.dropped.append(f"{_name(layer)}: visibility is none")
    for layer in layers:
        if layer.get("type") in {"background", "raster", "heatmap"}:
            result.dropped.append(
                f"{_name(layer)}: {layer.get('type')} layers have no QGIS vector equivalent"
            )
    if not drawable:
        result.notes.append("No circle, line or fill style layer applies; QGIS draws its default.")
        return result
    chosen = drawable[0]
    if geometry_hint is not None:
        matching = [
            layer for layer in drawable if GEOMETRY.get(str(layer.get("type"))) == geometry_hint
        ]
        if matching:
            chosen = matching[0]
    for layer in drawable:
        if layer is not chosen:
            result.dropped.append(
                f"{_name(layer)}: QGIS draws one renderer per layer, so only "
                f"{_name(chosen)} is applied"
            )
    result.kept.append(f"{_name(chosen)} ({chosen.get('type')})")
    if isinstance(chosen.get("id"), str):
        result.chosen_id = str(chosen["id"])
    result.renderer = _renderer(chosen, result)
    _labels(chosen, result)
    _filter(chosen, result)
    return result


def _visible(layer: dict[str, Any]) -> bool:
    layout = layer.get("layout")
    if isinstance(layout, dict):
        return layout.get("visibility") != "none"
    return True


def _name(layer: dict[str, Any]) -> str:
    return str(layer.get("id") or layer.get("type") or "style layer")


def _renderer(layer: dict[str, Any], result: Conversion) -> Renderer:
    """Build the renderer of one style layer, recording each lossy step."""
    kind = str(layer.get("type"))
    paint = layer.get("paint") if isinstance(layer.get("paint"), dict) else {}
    geometry = GEOMETRY.get(kind, "point")
    colour_key = COLOUR_KEYS.get(kind, "fill-color")
    painted = paint.get(colour_key)
    driven = _data_driven(painted)
    # A colour the renderer turns into classes is not a loss, so the base
    # symbol is read without it.
    readable = (
        {key: value for key, value in paint.items() if key != colour_key} if driven else paint
    )
    base = _base_symbol(kind, geometry, readable, result)
    if driven is None:
        return Renderer(kind="single", symbol=base)
    attribute, stops, default, mode = driven
    missing = _input_fallback(painted[1] if isinstance(painted, list) else None)
    if missing is not None:
        result.notes.append(
            f"The colour reads {attribute!r} through a coalesce giving {missing:g} where it is "
            "missing. A QGIS renderer classes the property itself, so a feature without it falls "
            "in no class and is not drawn."
        )
    if mode == "match":
        categories = tuple(
            Category(value=value, symbol=_recolour(base, str(colour)), label=str(value))
            for value, colour in stops
        )
        result.kept.append(f"match on {attribute!r} as {len(categories)} categories")
        return Renderer(
            kind="categorized",
            symbol=_recolour(base, default or base.color),
            attribute=attribute,
            categories=categories,
        )
    ranges = _ranges(base, stops, default)
    result.kept.append(f"step on {attribute!r} as {len(ranges)} graduated classes")
    return Renderer(
        kind="graduated",
        symbol=_recolour(base, default or base.color),
        attribute=attribute,
        ranges=ranges,
    )


def _ranges(base: Symbol, stops: list[tuple[Any, Any]], default: str | None) -> tuple[Range, ...]:
    """Turn the stops of a ``step`` expression into graduated classes."""
    ranges: list[Range] = []
    lower: float | None = None
    colour = default or base.color
    for value, stop_colour in stops:
        upper = float(value) if isinstance(value, int | float) else None
        ranges.append(
            Range(
                lower=lower,
                upper=upper,
                symbol=_recolour(base, str(colour)),
                label=_range_label(lower, upper),
            )
        )
        lower, colour = upper, stop_colour
    ranges.append(
        Range(
            lower=lower,
            upper=None,
            symbol=_recolour(base, str(colour)),
            label=_range_label(lower, None),
        )
    )
    return tuple(ranges)


def _range_label(lower: float | None, upper: float | None) -> str:
    if lower is None:
        return f"< {upper:g}" if upper is not None else "all"
    if upper is None:
        return f">= {lower:g}"
    return f"{lower:g} to {upper:g}"


def _recolour(symbol: Symbol, colour: str) -> Symbol:
    return Symbol(
        geometry=symbol.geometry,
        color=colour,
        size=symbol.size,
        outline_color=symbol.outline_color,
        outline_width=symbol.outline_width,
        dash=symbol.dash,
        opacity=symbol.opacity,
    )


def _base_symbol(kind: str, geometry: str, paint: dict[str, Any], result: Conversion) -> Symbol:
    """Read the constant part of a layer's paint properties."""
    if kind == "circle":
        return Symbol(
            geometry=geometry,
            color=_colour(paint.get("circle-color"), DEFAULT_COLOR, "circle-color", result),
            size=_length(paint.get("circle-radius"), DEFAULT_RADIUS, "circle-radius", result),
            outline_color=_optional_colour(paint.get("circle-stroke-color"), result),
            outline_width=_length(
                paint.get("circle-stroke-width"), 0.0, "circle-stroke-width", result
            ),
            opacity=_length(paint.get("circle-opacity"), 1.0, "circle-opacity", result),
        )
    if kind == "line":
        dash = paint.get("line-dasharray")
        return Symbol(
            geometry=geometry,
            color=_colour(paint.get("line-color"), "#000000", "line-color", result),
            size=_length(paint.get("line-width"), DEFAULT_WIDTH, "line-width", result),
            dash=tuple(
                float(value)
                for value in (dash if isinstance(dash, list) else [])
                if isinstance(value, int | float)
            ),
            opacity=_length(paint.get("line-opacity"), 1.0, "line-opacity", result),
        )
    if kind == "symbol":
        return Symbol(geometry=geometry, color=DEFAULT_COLOR, size=DEFAULT_RADIUS)
    return Symbol(
        geometry=geometry,
        color=_colour(paint.get("fill-color"), DEFAULT_COLOR, "fill-color", result),
        outline_color=_optional_colour(paint.get("fill-outline-color"), result),
        outline_width=0.26,
        opacity=_length(paint.get("fill-opacity"), 1.0, "fill-opacity", result),
    )


def _colour(value: object, default: str, name: str, result: Conversion) -> str:
    """Return a constant colour, falling back to ``default`` with a note."""
    if isinstance(value, str):
        return value
    if value is None:
        return default
    literal = _constant(value)
    if isinstance(literal, str):
        return literal
    result.notes.append(
        f"{name} is a {_expression_kind(value)} expression; QGIS draws the constant {default}."
    )
    return default


def _optional_colour(value: object, result: Conversion) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        return value
    literal = _constant(value)
    if isinstance(literal, str):
        return literal
    result.notes.append(f"An outline colour is a {_expression_kind(value)} expression; dropped.")
    return None


def _length(value: object, default: float, name: str, result: Conversion) -> float:
    """Return a constant number, falling back to ``default`` with a note."""
    if isinstance(value, int | float) and not isinstance(value, bool):
        return float(value)
    if value is None:
        return default
    literal = _constant(value)
    if isinstance(literal, int | float) and not isinstance(literal, bool):
        return float(literal)
    fallback = _first_stop_number(value)
    if fallback is not None:
        result.notes.append(
            f"{name} is a {_expression_kind(value)} expression; QGIS draws its first stop "
            f"({fallback:g})."
        )
        return fallback
    result.notes.append(
        f"{name} is a {_expression_kind(value)} expression; QGIS draws the constant {default:g}."
    )
    return default


def _expression_kind(value: object) -> str:
    if isinstance(value, list) and value and isinstance(value[0], str):
        return str(value[0])
    return "non-constant"


def _constant(value: object) -> Any:
    """Return the value of a ``["literal", x]`` expression, else None."""
    if isinstance(value, list) and len(value) == 2 and value[0] == "literal":
        return value[1]
    return None


def _first_stop_number(value: object) -> float | None:
    """Return the first output of an interpolate or step expression, if it is a number."""
    if not isinstance(value, list) or not value:
        return None
    if value[0] == "step" and len(value) > 2:
        # ["step", input, base, stop, output, ...]: the base is the output
        # below the first stop.
        outputs = [value[2], *value[4::2]]
    elif value[0] == "interpolate" and len(value) > 4:
        # ["interpolate", interpolation, input, stop, output, ...]
        outputs = list(value[4::2])
    else:
        return None
    for item in outputs:
        if isinstance(item, int | float) and not isinstance(item, bool):
            return float(item)
    return None


def _data_driven(value: object) -> tuple[str, list[tuple[Any, Any]], str | None, str] | None:
    """Return (attribute, stops, default, mode) of a match or step over one property."""
    if not isinstance(value, list) or len(value) < 4:
        return None
    mode = value[0]
    if mode not in {"match", "step"}:
        return None
    attribute = _input_field(value[1])
    if attribute is None:
        return None
    if mode == "match":
        body, default = value[2:-1], value[-1]
        if len(body) % 2:
            return None
        stops = [(body[index], body[index + 1]) for index in range(0, len(body), 2)]
        flat: list[tuple[Any, Any]] = []
        for key, output in stops:
            keys = key if isinstance(key, list) else [key]
            flat.extend((item, output) for item in keys)
        return attribute, flat, _as_colour(default), "match"
    base, body = value[2], value[3:]
    if len(body) % 2:
        return None
    stops = [(body[index], body[index + 1]) for index in range(0, len(body), 2)]
    return attribute, stops, _as_colour(base), "step"


def _as_colour(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _property_name(value: object) -> str | None:
    """Return the property a ``["get", name]`` expression reads."""
    if isinstance(value, list) and len(value) == 2 and value[0] == "get":
        return str(value[1]) if isinstance(value[1], str) else None
    return None


# Casts a document may wrap the input of a data-driven expression in. They say
# what type the tiles hold, not what to draw, so the property underneath is
# what a renderer keys on. ``coalesce`` wraps it the same way: it names the
# property and what a feature missing it reads as.
_CASTS = ("to-number", "to-string", "to-boolean", "number", "string")


def _input_field(value: object) -> str | None:
    """Return the property an expression's input reads, through casts and coalesce."""
    name = _property_name(value)
    if name is not None:
        return name
    if not isinstance(value, list) or len(value) < 2:
        return None
    if len(value) == 2 and value[0] in _CASTS:
        return _property_name(value[1])
    if value[0] == "coalesce":
        return next((found for item in value[1:] if (found := _input_field(item)) is not None), None)
    return None


def _input_fallback(value: object) -> float | None:
    """Return the number a ``coalesce`` input stands in where the property is missing."""
    if not isinstance(value, list) or len(value) < 2 or value[0] != "coalesce":
        return None
    for item in reversed(value[1:]):
        if not isinstance(item, bool) and isinstance(item, int | float):
            return float(item)
    return None


@dataclass(frozen=True)
class DataColour:
    """A QGIS expression for a colour MapLibre drives from one feature property."""

    expression: str
    attribute: str
    # The colour below the first stop, which a renderer can use as the static
    # colour behind the expression so a legend swatch and a feature missing the
    # property still show something.
    base: str
    note: str | None = None


def colour_expression(value: object) -> DataColour | None:
    """Return the QGIS expression of a colour driven by a feature property.

    A tiled vector layer carries one symbol per style layer, so its colour has
    to be a data-defined expression rather than a renderer's classes.
    ``QgsMapBoxGlStyleConverter`` does not write one: for ``interpolate`` over
    a property it leaves no data-defined colour at all and a transparent
    symbol, and for ``step`` over one it writes a ``CASE`` whose colour
    literals are empty. Either way the layer draws nothing. This builds the
    expression from the document instead.

    ``None`` means the value is not a colour that can be driven this way: a
    constant, or an expression over something other than a single property.
    """
    if not isinstance(value, list) or not value:
        return None
    if value[0] == "interpolate":
        return _interpolated_colour(value)
    driven = _data_driven(value)
    if driven is None:
        return None
    attribute, stops, default, mode = driven
    reader = _quote_field(attribute)
    branches: list[str] = []
    if mode == "match":
        for key, output in stops:
            literal, operand = _colour_literal(output), _operand(key)
            if literal is None or operand is None:
                return None
            branches.append(f"WHEN {reader} = {operand} THEN {literal}")
        fallback = _colour_literal(default)
        if fallback is None:
            return None
        return DataColour(_case(branches, fallback), attribute, default or DEFAULT_COLOR)
    numeric, guard = _numeric_reader(reader, value[1])
    below = _colour_literal(default)
    if below is None:
        return None
    colour = below
    for stop, output in stops:
        literal = _colour_literal(output)
        if literal is None or isinstance(stop, bool) or not isinstance(stop, int | float):
            return None
        branches.append(f"WHEN {numeric} < {float(stop):g} THEN {colour}")
        colour = literal
    return DataColour(
        _case(branches, colour, guard=guard), attribute, str(default or DEFAULT_COLOR)
    )


def _numeric_reader(reader: str, source: object) -> tuple[str, str | None]:
    """Return the numeric reader of an expression's input, and the NULL guard it needs.

    A ``coalesce`` input names the number a feature missing the property reads
    as, so the reader supplies it and no feature is left unpainted; without one
    the caller guards the missing property with NULL.
    """
    numeric = f"to_real({reader})"
    missing = _input_fallback(source)
    if missing is None:
        return numeric, numeric
    return f"coalesce({numeric}, {missing:g})", None


def _interpolated_colour(value: list[Any]) -> DataColour | None:
    """Return the expression of ``["interpolate", method, input, stop, colour, ...]``."""
    if len(value) < 7:
        return None
    attribute = _input_field(value[2])
    if attribute is None:
        return None
    body = value[3:]
    if len(body) % 2:
        return None
    stops: list[tuple[float, str]] = []
    for index in range(0, len(body), 2):
        stop, literal = body[index], _colour_literal(body[index + 1])
        if literal is None or isinstance(stop, bool) or not isinstance(stop, int | float):
            return None
        if stops and float(stop) <= stops[-1][0]:
            return None
        stops.append((float(stop), literal))
    numeric, guard = _numeric_reader(_quote_field(attribute), value[2])
    branches = [f"WHEN {numeric} <= {stops[0][0]:g} THEN {stops[0][1]}"]
    for (low, low_colour), (high, high_colour) in pairwise(stops):
        ratio = f"({numeric} - {low:g}) / {high - low:g}"
        branches.append(
            f"WHEN {numeric} < {high:g} THEN color_mix_rgb({low_colour}, {high_colour}, {ratio})"
        )
    method = value[1][0] if isinstance(value[1], list) and value[1] else None
    note = None
    if method != "linear":
        note = f"{method or 'the'} interpolation is drawn as a linear one"
    first = stops[0][1]
    return DataColour(
        _case(branches, stops[-1][1], guard=guard), attribute, first[1:-1], note=note
    )


def _case(branches: list[str], fallback: str, guard: str | None = None) -> str:
    """Return a QGIS ``CASE`` expression, NULL where the property is missing."""
    if guard is not None:
        branches = [f"WHEN {guard} IS NULL THEN NULL", *branches]
    return "CASE " + " ".join(branches) + f" ELSE {fallback} END"


def _colour_literal(value: object) -> str | None:
    """Return a colour string as a quoted QGIS literal."""
    if not isinstance(value, str):
        return None
    return "'" + value.replace("'", "''") + "'"


def _labels(layer: dict[str, Any], result: Conversion) -> None:
    """Record the field a symbol layer labels with."""
    layout = layer.get("layout") if isinstance(layer.get("layout"), dict) else {}
    field_name = _property_name(layout.get("text-field"))
    if field_name is None and isinstance(layout.get("text-field"), str):
        text = str(layout["text-field"]).strip()
        if text.startswith("{") and text.endswith("}"):
            field_name = text[1:-1]
    if field_name is not None:
        result.label_field = field_name
        result.kept.append(f"labels from {field_name!r}")


def _filter(layer: dict[str, Any], result: Conversion) -> None:
    """Convert a style layer's filter to a QGIS expression where it is direct."""
    raw = layer.get("filter")
    if raw is None:
        return
    expression = filter_expression(raw)
    if expression is None:
        result.notes.append("The style layer's filter has no QGIS equivalent; every feature draws.")
        return
    result.subset = expression
    result.kept.append(f"filter as {expression}")


_COMPARISONS = {"==": "=", "!=": "<>", "<": "<", ">": ">", "<=": "<=", ">=": ">="}


def filter_expression(value: object) -> str | None:
    """Return the QGIS expression of a MapLibre filter, or None when it has none."""
    if not isinstance(value, list) or not value:
        return None
    head = value[0]
    if head in _COMPARISONS and len(value) == 3:
        left, right = _operand(value[1]), _operand(value[2])
        if left is None or right is None:
            return None
        return f"{left} {_COMPARISONS[head]} {right}"
    if head in {"all", "any"} and len(value) > 1:
        parts = [filter_expression(item) for item in value[1:]]
        if any(part is None for part in parts):
            return None
        joiner = " AND " if head == "all" else " OR "
        return "(" + joiner.join(str(part) for part in parts) + ")"
    if head == "!" and len(value) == 2:
        inner = filter_expression(value[1])
        return f"NOT ({inner})" if inner else None
    if head == "in" and len(value) > 2:
        left = _operand(value[1])
        items = [_operand(item) for item in value[2:]]
        if left is None or any(item is None for item in items):
            return None
        return f"{left} IN ({', '.join(str(item) for item in items)})"
    if head in {"has", "!has"} and len(value) == 2 and isinstance(value[1], str):
        quoted = _quote_field(value[1])
        return f"{quoted} IS NOT NULL" if head == "has" else f"{quoted} IS NULL"
    return None


def _operand(value: object) -> str | None:
    name = _property_name(value)
    if name is not None:
        return _quote_field(name)
    if isinstance(value, str):
        return "'" + value.replace("'", "''") + "'"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float):
        return f"{value:g}"
    return None


def _quote_field(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'
