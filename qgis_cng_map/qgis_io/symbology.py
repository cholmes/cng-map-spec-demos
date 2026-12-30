"""Build QGIS symbols and renderers from the converted MapLibre style."""

from __future__ import annotations

import math
import re
from typing import Any

from qgis.core import (
    Qgis,
    QgsCategorizedSymbolRenderer,
    QgsFillSymbol,
    QgsGraduatedSymbolRenderer,
    QgsLineSymbol,
    QgsMarkerSymbol,
    QgsPalLayerSettings,
    QgsRendererCategory,
    QgsRendererRange,
    QgsSingleSymbolRenderer,
    QgsSymbol,
    QgsVectorLayerSimpleLabeling,
)
from qgis.PyQt.QtGui import QColor

from qgis_cng_map.core.style import Renderer, Symbol

# MapLibre paint values are CSS pixels, so every symbol is sized in pixels.
PIXELS = Qgis.RenderUnit.Pixels
_RGB = re.compile(r"rgba?\(([^)]*)\)", re.IGNORECASE)
_HSL = re.compile(r"hsla?\(([^)]*)\)", re.IGNORECASE)


def colour(value: str, fallback: str = "#3388ff") -> QColor:
    """Return the QColor of a CSS colour string, including ``rgba`` and ``hsl``."""
    match = _RGB.fullmatch(value.strip())
    if match is not None:
        parts = _numbers(match.group(1))
        if len(parts) >= 3:
            alpha = round(parts[3] * 255) if len(parts) > 3 else 255
            return QColor(int(parts[0]), int(parts[1]), int(parts[2]), max(0, min(255, alpha)))
    match = _HSL.fullmatch(value.strip())
    if match is not None:
        parts = _numbers(match.group(1))
        if len(parts) >= 3:
            found = QColor.fromHslF(
                (parts[0] % 360) / 360.0,
                max(0.0, min(1.0, parts[1] / 100.0)),
                max(0.0, min(1.0, parts[2] / 100.0)),
            )
            if len(parts) > 3:
                found.setAlphaF(max(0.0, min(1.0, parts[3])))
            return found
    found = QColor(value)
    return found if found.isValid() else QColor(fallback)


def _numbers(text: str) -> list[float]:
    parts: list[float] = []
    for item in text.replace("/", ",").split(","):
        cleaned = item.strip().rstrip("%")
        try:
            parts.append(float(cleaned))
        except ValueError:
            return parts
    return parts


def symbol_for(spec: Symbol) -> QgsSymbol:
    """Return the QGIS symbol of one converted MapLibre symbol."""
    if spec.geometry == "point":
        symbol = QgsMarkerSymbol.createSimple({"name": "circle"})
        marker = symbol.symbolLayer(0)
        marker.setColor(colour(spec.color))
        symbol.setSizeUnit(PIXELS)
        # A MapLibre circle-radius is a radius; a QGIS marker size is a width.
        symbol.setSize(max(0.1, spec.size * 2))
        if spec.outline_color:
            marker.setStrokeColor(colour(spec.outline_color, "#ffffff"))
            marker.setStrokeWidth(spec.outline_width)
            marker.setStrokeWidthUnit(PIXELS)
        else:
            marker.setStrokeStyle(_no_pen())
    elif spec.geometry == "line":
        symbol = QgsLineSymbol.createSimple({})
        line = symbol.symbolLayer(0)
        line.setColor(colour(spec.color, "#000000"))
        symbol.setWidthUnit(PIXELS)
        symbol.setWidth(max(0.1, spec.size))
        if spec.dash:
            line.setUseCustomDashPattern(True)
            line.setCustomDashPatternUnit(PIXELS)
            line.setCustomDashVector([value * max(1.0, spec.size) for value in spec.dash])
    else:
        symbol = QgsFillSymbol.createSimple({})
        fill = symbol.symbolLayer(0)
        fill.setColor(colour(spec.color))
        if spec.outline_color:
            fill.setStrokeColor(colour(spec.outline_color))
            fill.setStrokeWidth(max(0.1, spec.outline_width))
            fill.setStrokeWidthUnit(PIXELS)
        else:
            fill.setStrokeStyle(_no_pen())
    symbol.setOpacity(max(0.0, min(1.0, spec.opacity)))
    return symbol


def _no_pen() -> Any:
    from qgis.PyQt.QtCore import Qt

    return Qt.PenStyle.NoPen


def renderer_for(spec: Renderer) -> Any:
    """Return the QGIS renderer of a converted style."""
    if spec.kind == "categorized" and spec.attribute:
        categories = [
            QgsRendererCategory(category.value, symbol_for(category.symbol), category.label)
            for category in spec.categories
        ]
        categories.append(QgsRendererCategory(None, symbol_for(spec.symbol), "other", True))
        return QgsCategorizedSymbolRenderer(spec.attribute, categories)
    if spec.kind == "graduated" and spec.attribute:
        ranges = [
            QgsRendererRange(
                -math.inf if item.lower is None else item.lower,
                math.inf if item.upper is None else item.upper,
                symbol_for(item.symbol),
                item.label,
            )
            for item in spec.ranges
        ]
        return QgsGraduatedSymbolRenderer(spec.attribute, ranges)
    return QgsSingleSymbolRenderer(symbol_for(spec.symbol))


def labeling_for(field_name: str) -> QgsVectorLayerSimpleLabeling:
    """Return simple labeling that writes one field."""
    settings = QgsPalLayerSettings()
    settings.fieldName = field_name
    settings.enabled = True
    return QgsVectorLayerSimpleLabeling(settings)
