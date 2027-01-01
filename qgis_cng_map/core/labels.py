"""Rewrite the label layout of a style layer into the subset QGIS converts.

``QgsMapBoxGlStyleConverter`` reads a ``text-field`` that is a string, a
``get``, a ``coalesce`` or a ``concat``, and nothing else. A ``format`` becomes
``concat("")`` and a ``case`` becomes ``CASE WHEN () THEN  END``, which is not
valid QGIS expression syntax, so the layer draws no text at all. Protomaps
basemaps write every name label as a ``format`` nested in a ``case``, so a
converted Protomaps style shows no country, city or water names.

This module flattens such a ``text-field`` to a ``coalesce`` over the name
properties it reads, and picks one font list out of a ``text-font``
expression. The label is then the feature's name rather than the style's
script-aware composition of it, which is as far as QGIS reaches.
"""

from __future__ import annotations

from typing import Any

# Expression operators QgsMapBoxGlStyleConverter reads in a text-field.
READABLE = frozenset({"get", "coalesce", "concat", "to-string"})
# Operators whose arguments test a feature rather than spell its label.
PREDICATES = frozenset(
    {
        "all",
        "any",
        "!",
        "==",
        "!=",
        "<",
        "<=",
        ">",
        ">=",
        "in",
        "!in",
        "has",
        "!has",
        "is-supported-script",
        "to-boolean",
        "within",
    }
)


def repair(layers: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[str]]:
    """Return the style layers with a convertible label layout, and the notes.

    A layer QGIS already converts is returned unchanged and draws as the style
    asks. A layer whose ``text-field`` QGIS cannot read is returned with a
    flattened one; a layer that reads no property at all keeps its own and is
    named in the notes, because its labels stay undrawn.
    """
    result: list[dict[str, Any]] = []
    flattened: list[str] = []
    lost: list[str] = []
    refonted = 0
    for layer in layers:
        layout = layer.get("layout")
        if layer.get("type") != "symbol" or not isinstance(layout, dict):
            result.append(layer)
            continue
        patch: dict[str, Any] = {}
        name = str(layer.get("id", ""))
        if "text-field" in layout and not readable(layout["text-field"]):
            field = text_field(layout["text-field"])
            if field is None:
                lost.append(name)
            else:
                patch["text-field"] = field
                flattened.append(name)
        fonts = font(layout.get("text-font"))
        if fonts is not None:
            patch["text-font"] = fonts
            refonted += 1
        if not patch:
            result.append(layer)
            continue
        result.append({**layer, "layout": {**layout, **patch}})
    notes: list[str] = []
    if flattened:
        notes.append(
            f"QGIS's GL converter reads no format or case in a text-field, so the label text of "
            f"{len(flattened)} style layers ({_few(flattened)}) is now a coalesce over the name "
            "properties each reads."
        )
    if refonted:
        notes.append(
            f"{refonted} style layers pick a font by expression, which QGIS cannot; "
            "each took the first font it names."
        )
    if lost:
        notes.append(
            f"{len(lost)} style layers label with an expression that reads no property "
            f"({_few(lost)}); QGIS draws no text for them."
        )
    return result, notes


def _few(names: list[str]) -> str:
    """Name the first few of a list, counting the rest."""
    if len(names) <= 4:
        return ", ".join(names)
    return ", ".join(names[:4]) + f" and {len(names) - 4} more"


def readable(value: object) -> bool:
    """Return whether QGIS's GL converter reads a ``text-field`` as written."""
    if isinstance(value, str | int | float) and not isinstance(value, bool):
        return True
    if not isinstance(value, list) or not value:
        return False
    if value[0] not in READABLE:
        return False
    return all(readable(item) for item in value[1:] if isinstance(item, list))


def text_field(value: object) -> list[Any] | None:
    """Return a ``coalesce`` over the properties a ``text-field`` labels with."""
    names = properties(value)
    if not names:
        return None
    if len(names) == 1:
        return ["get", names[0]]
    return ["coalesce", *(["get", name] for name in names)]


def properties(value: object) -> tuple[str, ...]:
    """Return the properties a ``text-field`` reads for text, in reading order.

    A property read by a test, such as the ``has`` of a ``case`` condition or
    the ``==`` under a ``format`` option, is not label text and is left out.
    """
    found: list[str] = []
    _walk(value, found)
    seen: dict[str, None] = {}
    for name in found:
        seen.setdefault(name, None)
    return tuple(seen)


def text_size(layout: object) -> float | None:
    """Return the smallest positive text size a ``text-size`` expression names.

    Only the value positions of the expression count, so the zoom a stop sits
    at is not mistaken for a size.
    """
    if not isinstance(layout, dict):
        return None
    found = [value for value in _numbers(layout.get("text-size")) if value > 0]
    return min(found) if found else None


def _numbers(value: object) -> list[float]:
    if isinstance(value, bool):
        return []
    if isinstance(value, int | float):
        return [float(value)]
    if not isinstance(value, list) or not value:
        return []
    if value[0] in PREDICATES or value[0] == "zoom":
        return []
    return [
        number
        for index in _value_positions(value[0], len(value))
        for number in _numbers(value[index])
    ]


def font(value: object) -> list[str] | None:
    """Return the first font list inside a ``text-font`` expression, or None.

    None means the value needs no repair: either it is already a font list, or
    it names no font at all.
    """
    if not isinstance(value, list) or _is_font_list(value):
        return None
    found = _font(value)
    return found


def _font(value: object) -> list[str] | None:
    if not isinstance(value, list):
        return None
    if _is_font_list(value):
        return [str(item) for item in value]
    for item in value[1:]:
        found = _font(item)
        if found is not None:
            return found
    return None


def _is_font_list(value: object) -> bool:
    return (
        isinstance(value, list)
        and bool(value)
        and all(isinstance(item, str) for item in value)
        and value[0] not in READABLE
        and value[0] not in PREDICATES
        and value[0] not in {"case", "step", "match", "interpolate", "literal", "format", "zoom"}
    )


def _walk(value: object, found: list[str]) -> None:
    """Collect the properties a text expression reads in a value position."""
    if not isinstance(value, list) or not value:
        return
    head = value[0]
    if head == "get" and len(value) > 1 and isinstance(value[1], str):
        found.append(value[1])
        return
    if head in PREDICATES or head == "zoom":
        return
    for index in _value_positions(head, len(value)):
        item = value[index]
        if isinstance(item, list):
            _walk(item, found)


def _value_positions(head: object, length: int) -> list[int]:
    """Return the argument indexes of an operator that hold a value, not a test.

    A stop's zoom, a condition and a match label are tests; what the operator
    yields at each of them is the value.
    """
    last = length - 1
    if head == "case":
        # case takes condition, value, condition, value, …, fallback.
        return [index for index in range(2, length) if index % 2 == 0 or index == last]
    if head == "step":
        # step takes an input, a first value, then stop, value pairs.
        return list(range(2, length, 2))
    if head in {"interpolate", "interpolate-hcl", "interpolate-lab"}:
        # interpolate takes a curve, an input, then stop, value pairs.
        return list(range(4, length, 2))
    if head == "match":
        # match takes an input, then label, output pairs, then a fallback.
        return [index for index in range(3, length) if index % 2 == 1 or index == last]
    return list(range(1, length))
