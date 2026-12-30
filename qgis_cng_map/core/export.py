"""Build a map document from a description of what is in a QGIS project.

``qgis_io.reader`` reads the project into the dataclasses here, which hold no
QGIS types, so the whole export is testable without QGIS.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from qgis_cng_map.core.document import SPEC_VERSION
from qgis_cng_map.core.hrefs import is_remote
from qgis_cng_map.core.style import Renderer, Symbol
from qgis_cng_map.core.zoom import zoom_range

# QGIS provider and source shapes this module turns back into a Source Object.
LOCAL_SOURCE_NOTE = (
    "The layer reads a file on this machine. The spec has no document form for it, "
    "so the layer is left out; upload the file and add it by URL."
)


@dataclass
class SourceDraft:
    """The source of one exported layer, already in spec shape."""

    type: str
    href: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        """Return the Source Object."""
        source: dict[str, Any] = {"type": self.type}
        if self.href is not None:
            source["href"] = self.href
        source.update(self.extra)
        return source


@dataclass
class LayerDraft:
    """One QGIS layer, read into the fields a Layer Object needs."""

    id: str
    title: str
    source: SourceDraft | None = None
    visible: bool = True
    opacity: float = 1.0
    min_scale: float | None = None
    max_scale: float | None = None
    group: str | None = None
    renderer: Renderer | None = None
    bbox: tuple[float, float, float, float] | None = None
    attribution: str | None = None
    fields: tuple[str, ...] = ()
    basemap: bool = False
    notes: list[str] = field(default_factory=list)


@dataclass
class GroupDraft:
    """One QGIS group, read into the fields a Group Object needs."""

    id: str
    title: str
    exclusive: bool = False


@dataclass
class ProjectDraft:
    """A whole project, ready to write as a map document."""

    title: str
    layers: list[LayerDraft] = field(default_factory=list)
    groups: list[GroupDraft] = field(default_factory=list)
    center: tuple[float, float] | None = None
    scale: float | None = None
    bbox: tuple[float, float, float, float] | None = None
    description: str | None = None
    thumbnail: str | None = None


def build(draft: ProjectDraft) -> tuple[dict[str, Any], list[str]]:
    """Return the map document of a project draft, and the notes about what was lost."""
    notes: list[str] = []
    latitude = draft.center[1] if draft.center is not None else 0.0
    document: dict[str, Any] = {
        "map_version": SPEC_VERSION,
        "type": "Map",
        "title": draft.title or "Untitled map",
        "updated": datetime.now(tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    if draft.description:
        document["description"] = draft.description
    if draft.thumbnail:
        document["thumbnail"] = draft.thumbnail
    if draft.center is not None and draft.scale:
        from qgis_cng_map.core.zoom import zoom_for_scale

        document["view"] = {
            "center": [round(draft.center[0], 6), round(draft.center[1], 6)],
            "zoom": round(zoom_for_scale(draft.scale, latitude), 2),
        }
    elif draft.center is not None:
        notes.append("The canvas had no scale, so the document carries no view.")
    if draft.bbox is not None:
        document["extent"] = {"bbox": [round(value, 6) for value in draft.bbox]}
    groups = [group for group in draft.groups if _has_members(group, draft.layers)]
    if groups:
        document["groups"] = [_group(group) for group in groups]
    layers: list[dict[str, Any]] = []
    for layer in draft.layers:
        notes.extend(f"{layer.title}: {note}" for note in layer.notes)
        if layer.source is None:
            if not layer.notes:
                notes.append(f"{layer.title}: {LOCAL_SOURCE_NOTE}")
            continue
        if layer.source.href is not None and not is_remote(layer.source.href):
            notes.append(f"{layer.title}: {LOCAL_SOURCE_NOTE}")
            continue
        if layer.source.href is None and "data" not in layer.source.extra:
            notes.append(
                f"{layer.title}: the source has no href, and only an inline geojson may omit one; "
                "the layer is left out."
            )
            continue
        written = _layer(layer, latitude, notes)
        if layer.basemap and "basemap" not in document:
            document["basemap"] = written
            continue
        layers.append(written)
    document["layers"] = layers
    return document, notes


def _has_members(group: GroupDraft, layers: list[LayerDraft]) -> bool:
    return any(layer.group == group.id for layer in layers)


def _group(group: GroupDraft) -> dict[str, Any]:
    written: dict[str, Any] = {"id": group.id}
    if group.title:
        written["title"] = group.title
    if group.exclusive:
        written["visibility_mode"] = "exclusive"
    return written


def _layer(layer: LayerDraft, latitude: float, notes: list[str]) -> dict[str, Any]:
    written: dict[str, Any] = {"id": layer.id, "title": layer.title}
    if layer.attribution:
        written["attribution"] = layer.attribution
    written["source"] = layer.source.as_dict() if layer.source else {}
    if layer.bbox is not None:
        written["bbox"] = [round(value, 6) for value in layer.bbox]
    if not layer.visible:
        written["visible"] = False
    if layer.opacity < 1.0:
        written["opacity"] = round(layer.opacity, 3)
    if layer.group:
        written["group"] = layer.group
    minzoom, maxzoom = zoom_range(layer.min_scale, layer.max_scale, latitude)
    if minzoom is not None:
        written["minzoom"] = minzoom
    if maxzoom is not None:
        written["maxzoom"] = maxzoom
    if layer.renderer is not None:
        style = style_layers(layer.id, layer.renderer)
        if style:
            written["style"] = {"layers": style}
        else:
            notes.append(
                f"{layer.title}: its symbology has no MapLibre equivalent; no style written."
            )
    return written


def style_layers(layer_id: str, renderer: Renderer) -> list[dict[str, Any]]:
    """Return the inline MapLibre style layers of a QGIS renderer."""
    if renderer.kind == "single":
        return [_style_layer(f"{layer_id}-style", renderer.symbol)]
    if renderer.kind == "categorized" and renderer.attribute:
        paint = _match_paint(renderer)
        base = _style_layer(f"{layer_id}-style", renderer.symbol)
        base["paint"][_colour_key(renderer.symbol.geometry)] = paint
        return [base]
    if renderer.kind == "graduated" and renderer.attribute:
        base = _style_layer(f"{layer_id}-style", renderer.symbol)
        base["paint"][_colour_key(renderer.symbol.geometry)] = _step_paint(renderer)
        return [base]
    return [_style_layer(f"{layer_id}-style", renderer.symbol)]


def _match_paint(renderer: Renderer) -> list[Any]:
    paint: list[Any] = ["match", ["get", renderer.attribute]]
    for category in renderer.categories:
        paint.extend([category.value, category.symbol.color])
    paint.append(renderer.symbol.color)
    return paint


def _step_paint(renderer: Renderer) -> list[Any]:
    classes = [item for item in renderer.ranges if item.lower is not None]
    paint: list[Any] = ["step", ["get", renderer.attribute], renderer.ranges[0].symbol.color]
    for item in classes:
        paint.extend([item.lower, item.symbol.color])
    return paint


def _colour_key(geometry: str) -> str:
    return {"point": "circle-color", "line": "line-color"}.get(geometry, "fill-color")


def _style_layer(style_id: str, symbol: Symbol) -> dict[str, Any]:
    """Return one MapLibre style layer for a QGIS symbol."""
    if symbol.geometry == "point":
        paint: dict[str, Any] = {
            "circle-color": symbol.color,
            "circle-radius": round(symbol.size, 2),
        }
        if symbol.outline_color:
            paint["circle-stroke-color"] = symbol.outline_color
            paint["circle-stroke-width"] = round(symbol.outline_width, 2)
        if symbol.opacity < 1:
            paint["circle-opacity"] = round(symbol.opacity, 3)
        return {"id": style_id, "type": "circle", "source": "data", "paint": paint}
    if symbol.geometry == "line":
        paint = {"line-color": symbol.color, "line-width": round(symbol.size, 2)}
        if symbol.dash:
            paint["line-dasharray"] = [round(value, 2) for value in symbol.dash]
        if symbol.opacity < 1:
            paint["line-opacity"] = round(symbol.opacity, 3)
        return {"id": style_id, "type": "line", "source": "data", "paint": paint}
    paint = {"fill-color": symbol.color}
    if symbol.outline_color:
        paint["fill-outline-color"] = symbol.outline_color
    if symbol.opacity < 1:
        paint["fill-opacity"] = round(symbol.opacity, 3)
    return {"id": style_id, "type": "fill", "source": "data", "paint": paint}
