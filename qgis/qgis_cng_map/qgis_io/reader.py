"""Read the current QGIS project into the dataclasses the export writes from."""

from __future__ import annotations

import json
from typing import Any

from qgis.core import (
    Qgis,
    QgsCategorizedSymbolRenderer,
    QgsCoordinateTransform,
    QgsGraduatedSymbolRenderer,
    QgsLayerTreeGroup,
    QgsLayerTreeLayer,
    QgsMapLayer,
    QgsProject,
    QgsRectangle,
    QgsSingleSymbolRenderer,
    QgsVectorLayer,
)

from qgis_cng_map.core import uris
from qgis_cng_map.core.export import (
    GroupDraft,
    LayerDraft,
    ProjectDraft,
    SourceDraft,
    identifier,
)
from qgis_cng_map.core.style import Category, Range, Renderer, Symbol
from qgis_cng_map.qgis_io.crs import wgs84
from qgis_cng_map.qgis_io.project import (
    BASEMAP,
    ENTRY_SCOPE,
    GROUP_ID,
    LAYER_ID,
    LAYER_JSON,
    SOURCE_HREF,
    SOURCE_JSON,
    SOURCE_TYPE,
    STYLE_HREF,
    STYLE_LAYER_ID,
)

# Millimetres to CSS pixels, at the 96 dpi a MapLibre style assumes.
MM_TO_PIXELS = 96.0 / 25.4


def read(project: QgsProject | None = None, canvas: Any = None, node: Any = None) -> ProjectDraft:
    """Return the project, or one group of it, as a draft document."""
    target = project if project is not None else QgsProject.instance()
    root = node if node is not None else target.layerTreeRoot()
    draft = ProjectDraft(title=target.title() or "Untitled map")
    _walk(root, draft, None)
    # The document lists layers bottom to top; the layer tree is top first.
    draft.layers.reverse()
    draft.groups.reverse()
    if canvas is not None:
        draft.center = _canvas_centre(canvas, target)
        draft.scale = float(canvas.scale())
    draft.bbox = _project_bbox(target, draft)
    draft.thumbnail = target.readEntry(ENTRY_SCOPE, "thumbnail", "")[0] or None
    draft.description = target.metadata().abstract() or None
    _read_kept_fields(target, draft)
    return draft


def _read_kept_fields(project: QgsProject, draft: ProjectDraft) -> None:
    """Read back the document fields the open stored for the export."""
    raw = project.readEntry(ENTRY_SCOPE, "document", "")[0]
    if not raw:
        return
    try:
        kept = json.loads(raw)
    except ValueError:
        return
    if not isinstance(kept, dict):
        return
    if isinstance(kept.get("projection"), str | dict):
        draft.projection = kept["projection"]
    if isinstance(kept.get("style_spec"), dict):
        draft.style_spec = kept["style_spec"]
    if isinstance(kept.get("interaction"), dict):
        draft.interaction = kept["interaction"]
    pair = kept.get("zoom_range")
    if isinstance(pair, list) and len(pair) == 2:
        draft.zoom_range = (float(pair[0]), float(pair[1]))
    if isinstance(kept.get("carried"), dict):
        draft.carried = kept["carried"]
    if isinstance(kept.get("view"), dict):
        draft.view_fields = kept["view"]
    if isinstance(kept.get("source_url"), str):
        draft.source_url = kept["source_url"]
        if isinstance(kept.get("source_title"), str):
            draft.source_title = kept["source_title"]


def _walk(node: Any, draft: ProjectDraft, group: str | None) -> None:
    for child in node.children():
        if isinstance(child, QgsLayerTreeGroup):
            group_id = str(child.customProperty(GROUP_ID) or "") or identifier(child.name())
            draft.groups.append(
                GroupDraft(
                    id=group_id,
                    title=child.name(),
                    exclusive=bool(child.isMutuallyExclusive()),
                    parent=group,
                )
            )
            _walk(child, draft, group_id)
        elif isinstance(child, QgsLayerTreeLayer) and child.layer() is not None:
            draft.layers.append(_layer(child.layer(), child.itemVisibilityChecked(), group))


def _layer(layer: QgsMapLayer, visible: bool, group: str | None) -> LayerDraft:
    # A layer the plugin opened records the document's own id. Deriving one
    # from the name is the last resort: two layers sharing a title collide
    # there, and a layer whose id is `tci` comes back as `true-colour-image`.
    recorded = str(layer.customProperty(LAYER_ID) or "")
    draft = LayerDraft(
        id=recorded or identifier(layer.name()),
        title=layer.name(),
        visible=visible,
        group=group,
        opacity=float(getattr(layer, "opacity", lambda: 1.0)()),
        attribution=layer.attribution() or None,
        description=layer.abstract() or None,
        basemap=bool(layer.customProperty(BASEMAP)),
        style_href=str(layer.customProperty(STYLE_HREF) or "") or None,
        style_layer_id=str(layer.customProperty(STYLE_LAYER_ID) or "") or None,
        carried=_carried(layer),
    )
    if layer.hasScaleBasedVisibility():
        draft.min_scale = float(layer.minimumScale()) or None
        draft.max_scale = float(layer.maximumScale()) or None
    source, note = _source(layer)
    draft.source = source
    if note is not None:
        draft.notes.append(note)
    draft.bbox = _layer_bbox(layer)
    if isinstance(layer, QgsVectorLayer):
        draft.renderer = _renderer(layer)
        if draft.renderer is None:
            draft.notes.append(
                f"The {type(layer.renderer()).__name__} symbology has no MapLibre equivalent; "
                "the layer is written with no style."
            )
    return draft


def _carried(layer: QgsMapLayer) -> dict[str, Any]:
    """Return the Layer Object fields the open stashed for the export."""
    raw = layer.customProperty(LAYER_JSON)
    if not raw:
        return {}
    try:
        kept = json.loads(str(raw))
    except ValueError:
        return {}
    return kept if isinstance(kept, dict) else {}


def _source(layer: QgsMapLayer) -> tuple[SourceDraft | None, str | None]:
    """Return the Source Object of a layer, from its own record or its URI."""
    recorded = layer.customProperty(SOURCE_JSON)
    if recorded:
        try:
            source = json.loads(str(recorded))
        except ValueError:
            source = {}
        if isinstance(source, dict) and source.get("type"):
            extra = {key: value for key, value in source.items() if key not in {"type", "href"}}
            return SourceDraft(type=str(source["type"]), href=source.get("href"), extra=extra), None
    kind = layer.customProperty(SOURCE_TYPE)
    href = layer.customProperty(SOURCE_HREF)
    if kind and href:
        return SourceDraft(type=str(kind), href=str(href)), None
    if kind == "geojson":
        return None, (
            "The layer came from inline GeoJSON. Re-embedding the features is not implemented, "
            "so the layer is left out."
        )
    return uris.parse(layer.providerType(), layer.source())


def _renderer(layer: QgsVectorLayer) -> Renderer | None:
    renderer = layer.renderer()
    geometry = _geometry(layer)
    if isinstance(renderer, QgsSingleSymbolRenderer):
        return Renderer(kind="single", symbol=_symbol(renderer.symbol(), geometry))
    if isinstance(renderer, QgsCategorizedSymbolRenderer):
        categories = [
            Category(
                value=category.value(),
                symbol=_symbol(category.symbol(), geometry),
                label=category.label(),
            )
            for category in renderer.categories()
            if category.value() not in (None, "")
        ]
        default = next(
            (
                _symbol(category.symbol(), geometry)
                for category in renderer.categories()
                if category.value() in (None, "")
            ),
            Symbol(geometry=geometry),
        )
        return Renderer(
            kind="categorized",
            symbol=default,
            attribute=renderer.classAttribute(),
            categories=tuple(categories),
        )
    if isinstance(renderer, QgsGraduatedSymbolRenderer):
        ranges = tuple(
            Range(
                lower=float(item.lowerValue()),
                upper=float(item.upperValue()),
                symbol=_symbol(item.symbol(), geometry),
                label=item.label(),
            )
            for item in renderer.ranges()
        )
        if not ranges:
            return None
        return Renderer(
            kind="graduated",
            symbol=ranges[0].symbol,
            attribute=renderer.classAttribute(),
            ranges=ranges,
        )
    return None


def _geometry(layer: QgsVectorLayer) -> str:
    kind = layer.geometryType()
    if kind == Qgis.GeometryType.Point:
        return "point"
    if kind == Qgis.GeometryType.Line:
        return "line"
    return "fill"


def _symbol(symbol: Any, geometry: str) -> Symbol:
    """Read one QGIS symbol into the shape the export writes."""
    if symbol is None:
        return Symbol(geometry=geometry)
    colour = symbol.color().name()
    size = _size(symbol, geometry)
    outline, outline_width, dash = _stroke(symbol)
    return Symbol(
        geometry=geometry,
        color=colour,
        size=size,
        outline_color=outline,
        outline_width=outline_width,
        dash=dash,
        opacity=float(symbol.opacity()),
    )


def _size(symbol: Any, geometry: str) -> float:
    if geometry == "point":
        return _pixels(symbol.size(), symbol.sizeUnit()) / 2.0
    if geometry == "line":
        return _pixels(symbol.width(), symbol.widthUnit())
    return 0.0


def _stroke(symbol: Any) -> tuple[str | None, float, tuple[float, ...]]:
    layer = symbol.symbolLayer(0) if symbol.symbolLayerCount() else None
    if layer is None:
        return None, 0.0, ()
    colour = None
    width = 0.0
    if hasattr(layer, "strokeColor") and hasattr(layer, "strokeStyle"):
        from qgis.PyQt.QtCore import Qt

        if layer.strokeStyle() != Qt.PenStyle.NoPen:
            colour = layer.strokeColor().name()
            width = _pixels(layer.strokeWidth(), layer.strokeWidthUnit())
    dash: tuple[float, ...] = ()
    if getattr(layer, "useCustomDashPattern", lambda: False)():
        dash = tuple(
            _pixels(value, layer.customDashPatternUnit()) for value in layer.customDashVector()
        )
    return colour, width, dash


def _pixels(value: float, unit: Any) -> float:
    """Return a symbol measurement in CSS pixels."""
    if unit == Qgis.RenderUnit.Pixels:
        return float(value)
    if unit == Qgis.RenderUnit.Points:
        return float(value) * 96.0 / 72.0
    return float(value) * MM_TO_PIXELS


def _canvas_centre(canvas: Any, project: QgsProject) -> tuple[float, float] | None:
    transform = QgsCoordinateTransform(project.crs(), wgs84(), project)
    try:
        point = transform.transform(canvas.center())
    except Exception:  # noqa: BLE001 - QgsCsException is not importable by name
        return None
    return (point.x(), point.y())


def _layer_bbox(layer: QgsMapLayer) -> tuple[float, float, float, float] | None:
    if not layer.isSpatial() or layer.extent().isNull() or layer.extent().isEmpty():
        return None
    transform = QgsCoordinateTransform(layer.crs(), wgs84(), QgsProject.instance())
    try:
        box = transform.transformBoundingBox(layer.extent())
    except Exception:  # noqa: BLE001 - see _canvas_centre
        return None
    return (box.xMinimum(), box.yMinimum(), box.xMaximum(), box.yMaximum())


def _project_bbox(
    project: QgsProject, draft: ProjectDraft
) -> tuple[float, float, float, float] | None:
    preset = project.viewSettings().presetFullExtent()
    if preset is not None and not preset.isNull():
        transform = QgsCoordinateTransform(preset.crs(), wgs84(), project)
        try:
            box = transform.transformBoundingBox(QgsRectangle(preset))
        except Exception:  # noqa: BLE001 - see _canvas_centre
            return None
        return (box.xMinimum(), box.yMinimum(), box.xMaximum(), box.yMaximum())
    boxes = [layer.bbox for layer in draft.layers if layer.bbox is not None]
    if not boxes:
        return None
    return (
        min(box[0] for box in boxes),
        min(box[1] for box in boxes),
        max(box[2] for box in boxes),
        max(box[3] for box in boxes),
    )
