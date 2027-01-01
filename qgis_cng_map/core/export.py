"""Build a map document from a description of what is in a QGIS project.

``qgis_io.reader`` reads the project into the dataclasses here, which hold no
QGIS types, so the whole export is testable without QGIS.
"""

from __future__ import annotations

import mimetypes
import posixpath
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from qgis_cng_map.core import extensions
from qgis_cng_map.core.credentials import warning as credential_warning
from qgis_cng_map.core.document import SPEC_VERSION, Layer, MapDocument
from qgis_cng_map.core.hrefs import is_remote
from qgis_cng_map.core.style import Renderer, Symbol
from qgis_cng_map.core.zoom import zoom_range

# Map-level fields QGIS holds no state of its own for. The open stashes them,
# the export writes them back exactly as they came, and says so: the document
# survives the round trip, but nothing in QGIS showed or edited them.
CARRIED_DOCUMENT_FIELDS = (
    ("id", "the map id"),
    ("attribution", "the map-level attribution"),
    ("license", "the licence of the map composition"),
    ("created", "the creation time"),
    ("keywords", "the keywords"),
    ("links", "the links (self, derived_from, uses)"),
    ("legend", "the map-level legend"),
)
# The same, per layer. ``slot`` and the two interaction objects ride along as
# custom properties; QGIS drew nothing from them.
CARRIED_LAYER_FIELDS = (
    ("slot", "a slot relative to the basemap's labels, which QGIS cannot place against"),
    ("popup", "a popup, approximated by a QGIS map tip"),
    ("tooltip", "a tooltip, approximated by a QGIS map tip"),
    ("highlight", "hover highlight, which QGIS has no per-layer concept for"),
    ("legend", "an authored legend, which QGIS does not render"),
    ("provenance", "catalog provenance, which QGIS has no field for"),
)


def carried_document_fields(document: MapDocument) -> dict[str, Any]:
    """Return the Map Object fields a QGIS project holds no state for.

    ``qgis_io.project`` stashes these on open and ``qgis_io.reader`` reads
    them back, so the export writes the document's own values rather than
    losing them. They live here so the export and the test simulation agree
    on what rides along.
    """
    carried: dict[str, Any] = {
        "id": document.id,
        "attribution": document.attribution,
        "license": document.license,
        "created": document.created,
        "keywords": list(document.keywords) or None,
        "links": [dict(link) for link in document.links] or None,
        "legend": document.legend,
        "extensions": list(document.extensions) or None,
    }
    return {key: value for key, value in carried.items() if value is not None}


def parent_url(document: MapDocument) -> str | None:
    """Return the URL a fork of this document cites as its parent.

    It is the document's own URL — the self link, or the URL it was opened
    from — when that is a URL another reader could fetch. A document opened
    from a file on this machine has no parent URL a published fork can name.
    """
    if document.url is not None and is_remote(document.url):
        return document.url
    return None


def carried_view_fields(document: MapDocument) -> dict[str, Any]:
    """Return the parts of the opening view a canvas centre and scale cannot carry."""
    if document.view is None:
        return {}
    view = {
        "bbox": list(document.view.bbox) if document.view.bbox is not None else None,
        "bearing": document.view.bearing or None,
        "pitch": document.view.pitch or None,
    }
    return {key: value for key, value in view.items() if value is not None}


def carried_layer_fields(layer: Layer) -> dict[str, Any]:
    """Return the Layer Object fields a QGIS layer holds no state for.

    ``slot`` rides along only when the document spelled something other than
    the default: writing ``below-labels`` into every layer would put the
    default in the document and claim a loss where nothing was dropped.
    """
    kept: dict[str, Any] = {}
    if layer.slot != "below-labels":
        kept["slot"] = layer.slot
    if layer.popup is not None:
        kept["popup"] = {"attributes": list(layer.popup.attributes)}
    if layer.tooltip is not None:
        kept["tooltip"] = {"attributes": list(layer.tooltip.attributes)}
    if layer.highlight:
        kept["highlight"] = True
    if layer.legend is not None:
        kept["legend"] = layer.legend
    if layer.provenance is not None:
        kept["provenance"] = layer.provenance
    return kept


_IDENTIFIER = re.compile(r"[^a-z0-9]+")


def identifier(name: str) -> str:
    """Return a document-safe id derived from a QGIS layer or group name.

    This is the last resort only. A layer the plugin opened records its own
    document id, which the reader reads back: two layers sharing a title would
    otherwise collide here, and a layer whose id is ``tci`` would come back as
    ``true-colour-image``.
    """
    cleaned = _IDENTIFIER.sub("-", name.strip().lower()).strip("-")
    return cleaned or "layer"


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
    description: str | None = None
    fields: tuple[str, ...] = ()
    basemap: bool = False
    # The stylesheet the layer still tracks, and the id of the style layer the
    # renderer came from, so the symbology is written back as a patch of it.
    style_href: str | None = None
    style_layer_id: str | None = None
    # Layer Object fields QGIS holds no state for, written back unchanged.
    carried: dict[str, Any] = field(default_factory=dict)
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
    # Map Object fields QGIS holds no state for, written back unchanged.
    carried: dict[str, Any] = field(default_factory=dict)
    # The opening view's ``bearing``, ``pitch`` and authored ``bbox``, which
    # the canvas's own centre and scale cannot carry.
    view_fields: dict[str, Any] = field(default_factory=dict)
    # The URL the document was opened from, and its title then. An export is
    # the spec's fork of that document, recorded as a derived_from link.
    source_url: str | None = None
    source_title: str | None = None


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
    for name, label in CARRIED_DOCUMENT_FIELDS:
        if draft.carried.get(name) is None:
            continue
        document[name] = draft.carried[name]
        notes.append(
            f"QGIS has no state for {label}: it is written back exactly as the document gave "
            "it, and nothing in QGIS showed it or let you change it."
        )
    if draft.source_url:
        _link_parent(document, draft.source_url, draft.source_title, notes)
    if draft.description:
        document["description"] = draft.description
    if draft.thumbnail:
        # The spec: a client that re-saves a map MUST NOT carry the parent's
        # thumbnail over as the fork's own.
        notes.append(
            "The document this project came from carried a thumbnail. It pictures the map "
            "before this export, so it is not carried over; generate a new one."
        )
    if draft.projection is not None and draft.projection != "EPSG:3857":
        document["projection"] = draft.projection
    if draft.style_spec is not None:
        document["style_spec"] = draft.style_spec
    if draft.interaction is not None:
        document["interaction"] = draft.interaction
    view: dict[str, Any] = {}
    if draft.center is not None and draft.scale:
        from qgis_cng_map.core.zoom import zoom_for_scale

        view = {
            "center": [round(draft.center[0], 6), round(draft.center[1], 6)],
            "zoom": round(zoom_for_scale(draft.scale, latitude), 2),
        }
        if draft.view_fields.get("bbox") is not None:
            # The authored box wins over centre and zoom wherever both are
            # written, so writing both would publish a view the canvas is not
            # looking at. The canvas has no box of its own: the box goes.
            notes.append(
                "The document's opening view was a bbox, which the spec makes win over a centre "
                "and a zoom. The canvas has a centre and a scale and no box, so the export "
                "writes those and the authored box is dropped."
            )
    elif draft.view_fields.get("bbox") is not None:
        # No canvas to read, so the authored box is still the opening view.
        view = {"bbox": draft.view_fields["bbox"]}
    elif draft.center is not None:
        notes.append("The canvas had no scale, so the document carries no view.")
    for name in ("bearing", "pitch"):
        if view and draft.view_fields.get(name):
            view[name] = draft.view_fields[name]
    if view:
        document["view"] = view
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
    kept: list[LayerDraft] = []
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
        leak = credential_warning(layer.source.href, saving=True)
        if leak is not None:
            notes.append(f"{layer.title}: {leak}")
        written = _layer(layer, latitude, notes)
        kept.append(layer)
        if layer.basemap and "basemap" not in document:
            document["basemap"] = written
            continue
        layers.append(written)
    document["layers"] = layers
    # The spec: exporters MUST declare every extension the document uses. The
    # document's own entries (vendor extensions included) are kept as given.
    declared = extensions.merged(draft.carried.get("extensions"), extensions.used(document))
    if declared:
        document["extensions"] = declared
    notes.extend(_carried_layer_notes(kept))
    if local_kept:
        notes.insert(0, WORKING_DOCUMENT_NOTE)
    return document, notes


def _link_parent(
    document: dict[str, Any], parent: str, title: str | None, notes: list[str]
) -> None:
    """Record the document this export forks, as the spec's fork rule asks.

    A project opened from a URL and exported again is the spec's fork of that
    document, so the export SHOULD write a ``derived_from`` link to it —
    lineage is cheap to write now and unrecoverable later. One already naming
    the parent is kept rather than duplicated, and the parent's ``self`` link
    is not carried over as this new document's own canonical URL.
    """
    links = [item for item in document.get("links") or [] if isinstance(item, dict)]
    kept = [
        item for item in links if not (item.get("rel") == "self" and item.get("href") == parent)
    ]
    if len(kept) < len(links):
        notes.append(
            "The parent document's self link named the URL this project was opened from. This "
            "export is a new document, so that link is not kept as its canonical URL."
        )
    if not any(item.get("rel") == "derived_from" and item.get("href") == parent for item in kept):
        link: dict[str, Any] = {"rel": "derived_from", "href": parent, "type": "application/json"}
        if title:
            link["title"] = title
        kept.append(link)
        notes.append(
            f"The project was opened from {parent}, so the export records a derived_from link "
            "to it: this document is a fork of that one."
        )
    if kept:
        document["links"] = kept
    else:
        document.pop("links", None)


def _carried_layer_notes(layers: list[LayerDraft]) -> list[str]:
    """Return one note per class of Layer field QGIS held no state for."""
    notes: list[str] = []
    for name, label in CARRIED_LAYER_FIELDS:
        affected = [layer.title for layer in layers if layer.carried.get(name) is not None]
        if not affected:
            continue
        notes.append(
            f"{len(affected)} layer(s) carry {label}: {', '.join(affected)}. Each is written "
            "back exactly as the document gave it; QGIS held no state of its own for it."
        )
    return notes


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
    if layer.description:
        written["description"] = layer.description
    if layer.attribution:
        written["attribution"] = layer.attribution
    written["source"] = layer.source.as_dict() if layer.source else {}
    for name, _label in CARRIED_LAYER_FIELDS:
        if layer.carried.get(name) is not None:
            written[name] = layer.carried[name]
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
    _write_style(layer, written, notes)
    return written


def _write_style(layer: LayerDraft, written: dict[str, Any], notes: list[str]) -> None:
    """Write the Style Object: the stylesheet it tracks, patched by the symbology.

    A layer that came in with ``style.href`` keeps it, so a cataloged layer
    goes on tracking its catalog. The converted symbology is written as the
    inline patch of the style layer it was read from — an override naming an
    id the referenced style lacks is ignored, so the id matters.
    """
    style: dict[str, Any] = {}
    if layer.style_href:
        style["href"] = layer.style_href
    if layer.renderer is not None:
        inline = style_layers(layer.id, layer.renderer)
        if inline:
            if layer.style_layer_id and len(inline) == 1:
                inline[0]["id"] = layer.style_layer_id
            elif layer.style_href:
                notes.append(
                    f"{layer.title}: the symbology is written as an override of the referenced "
                    "stylesheet, but the style layer it came from is not recorded, so a reader "
                    "that cannot match the id will ignore the override."
                )
            style["layers"] = inline
        else:
            notes.append(
                f"{layer.title}: its symbology has no MapLibre equivalent; no style written."
            )
    if style:
        written["style"] = style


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
