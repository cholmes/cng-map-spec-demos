"""Build a map document from a description of what is in a QGIS project.

``qgis_io.reader`` reads the project into the dataclasses here, which hold no
QGIS types, so the whole export is testable without QGIS.
"""

from __future__ import annotations

import mimetypes
import posixpath
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from qgis_cng_map.core.document import SPEC_VERSION
from qgis_cng_map.core.hrefs import is_remote
from qgis_cng_map.core.style import Renderer, Symbol
from qgis_cng_map.core.zoom import zoom_range

# What a published export says when it drops a local-file layer.
LOCAL_SOURCE_NOTE = (
    "The layer reads a file on this machine, which a published document must not name. "
    "The layer is left out; upload the file and add it by URL."
)
# What a working export says when it keeps one.
WORKING_DOCUMENT_NOTE = (
    "This is a working document: it names local files the reader must supply, so it is "
    "not publishable as written. Export for publishing uploads or drops those layers."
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
    parent: str | None = None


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
    # Document fields QGIS has no state for, kept so open -> export preserves them.
    projection: str | dict[str, Any] | None = None
    style_spec: dict[str, Any] | None = None
    interaction: dict[str, Any] | None = None
    zoom_range: tuple[float, float] | None = None


def build(draft: ProjectDraft, *, published: bool = False) -> tuple[dict[str, Any], list[str]]:
    """Return the map document of a project draft, and the notes about what was lost.

    A **working** export (the default) writes a layer that reads a local file
    as a ``local`` source, which is valid only on the machine that wrote it.
    A **published** export (``published=True``) leaves such layers out, as the
    spec requires of documents shared beyond the authoring machine.
    """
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
    if draft.projection is not None and draft.projection != "EPSG:3857":
        document["projection"] = draft.projection
    if draft.style_spec is not None:
        document["style_spec"] = draft.style_spec
    if draft.interaction is not None:
        document["interaction"] = draft.interaction
    if draft.center is not None and draft.scale:
        from qgis_cng_map.core.zoom import zoom_for_scale

        document["view"] = {
            "center": [round(draft.center[0], 6), round(draft.center[1], 6)],
            "zoom": round(zoom_for_scale(draft.scale, latitude), 2),
        }
    elif draft.center is not None:
        notes.append("The canvas had no scale, so the document carries no view.")
    extent: dict[str, Any] = {}
    if draft.bbox is not None:
        extent["bbox"] = [round(value, 6) for value in draft.bbox]
    if draft.zoom_range is not None:
        # The exporter writes only the 0.2 spelling, never minzoom/maxzoom.
        extent["zoom_range"] = list(draft.zoom_range)
    if extent:
        document["extent"] = extent
    groups = _kept_groups(draft)
    if groups:
        document["groups"] = [_group(group) for group in groups]
    layers: list[dict[str, Any]] = []
    local_kept = False
    for layer in draft.layers:
        notes.extend(f"{layer.title}: {note}" for note in layer.notes)
        if layer.source is None:
            if not layer.notes:
                notes.append(f"{layer.title}: {LOCAL_SOURCE_NOTE}")
            continue
        local = _as_local(layer.source)
        if local is not None:
            if published:
                notes.append(f"{layer.title}: {LOCAL_SOURCE_NOTE}")
                continue
            layer.source = local
            local_kept = True
            notes.append(
                f"{layer.title}: reads the local file {local.extra['name']!r}; written as a "
                "local source, valid in a working document only."
            )
        elif layer.source.href is None and "data" not in layer.source.extra:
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
    if local_kept:
        notes.insert(0, WORKING_DOCUMENT_NOTE)
    return document, notes


def _as_local(source: SourceDraft) -> SourceDraft | None:
    """Return the ``local`` Source Object of a layer that reads a local file.

    A source whose href names something on this machine — or one that already
    is a ``local`` source, round-tripped — has no publishable form; the
    working-document form names the file so the reader can re-supply it.
    """
    if source.type == "local":
        if "name" in source.extra:
            return SourceDraft(type="local", extra=dict(source.extra))
        source = SourceDraft(type="local", href=source.href)
    if source.href is None or is_remote(source.href):
        return None
    path = source.href
    extra: dict[str, Any] = {"name": posixpath.basename(urlsplit(path).path) or path}
    media_type = mimetypes.guess_type(path)[0]
    if media_type:
        extra["media_type"] = media_type
    file = Path(path)
    if file.is_file():
        extra["size"] = file.stat().st_size
    return SourceDraft(type="local", extra=extra)


def _kept_groups(draft: ProjectDraft) -> list[GroupDraft]:
    """Return the groups to write: those with layers, and their ancestors."""
    parents = {group.id: group.parent for group in draft.groups}
    kept: set[str] = set()
    for layer in draft.layers:
        name = layer.group
        while name is not None and name not in kept:
            kept.add(name)
            name = parents.get(name)
    return [group for group in draft.groups if group.id in kept]


def _group(group: GroupDraft) -> dict[str, Any]:
    written: dict[str, Any] = {"id": group.id}
    if group.title:
        written["title"] = group.title
    if group.exclusive:
        written["visibility_mode"] = "exclusive"
    if group.parent:
        written["parent"] = group.parent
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
