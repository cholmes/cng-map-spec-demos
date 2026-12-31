"""The spec's normative default portrayal, for a feature source with no style.

``examples/default-portrayal.style.json`` in the spec repository is **the**
default portrayal: a Layer Style profile document with a fill, its outline, a
line and a circle layer, keyed on geometry type. It is vendored here verbatim
so a style-less feature layer draws the same colours in QGIS as everywhere
else, rather than whatever random symbology QGIS picks.
"""

from __future__ import annotations

from typing import Any

# The four layers of examples/default-portrayal.style.json, unmodified.
DEFAULT_PORTRAYAL: tuple[dict[str, Any], ...] = (
    {
        "id": "default-fill",
        "type": "fill",
        "source": "data",
        "filter": ["==", ["geometry-type"], "Polygon"],
        "paint": {"fill-color": "#4a6f8a", "fill-opacity": 0.35},
    },
    {
        "id": "default-fill-outline",
        "type": "line",
        "source": "data",
        "filter": ["==", ["geometry-type"], "Polygon"],
        "layout": {"line-join": "round"},
        "paint": {"line-color": "#2c4557", "line-width": 1},
    },
    {
        "id": "default-line",
        "type": "line",
        "source": "data",
        "filter": ["==", ["geometry-type"], "LineString"],
        "layout": {"line-cap": "round", "line-join": "round"},
        "paint": {"line-color": "#2c4557", "line-width": 1.5},
    },
    {
        "id": "default-circle",
        "type": "circle",
        "source": "data",
        "filter": ["==", ["geometry-type"], "Point"],
        "paint": {
            "circle-color": "#4a6f8a",
            "circle-radius": 4,
            "circle-stroke-color": "#ffffff",
            "circle-stroke-width": 1,
        },
    },
)
# The geometry each portrayal layer's ``geometry-type`` filter selects.
_GEOMETRY = {"Polygon": "fill", "LineString": "line", "Point": "point"}

NOTE = (
    "The document gives no style, so the layer draws the spec's normative default portrayal "
    "rather than QGIS's own random symbology."
)


def for_geometry(geometry: str | None) -> list[dict[str, Any]]:
    """Return the default-portrayal layers that draw one geometry kind.

    The ``geometry-type`` filter is dropped from each layer returned: QGIS
    selects by the layer's own geometry, so keeping the filter would only
    report itself as a filter QGIS cannot convert.
    """
    found: list[dict[str, Any]] = []
    for layer in DEFAULT_PORTRAYAL:
        wanted = _GEOMETRY.get(str(layer["filter"][2]))
        if geometry is not None and wanted != geometry:
            continue
        found.append({key: value for key, value in layer.items() if key != "filter"})
    return found
