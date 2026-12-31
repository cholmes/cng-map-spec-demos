"""Read a Cloud-Native Map document into dataclasses, ignoring unknown fields."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from qgis_cng_map.core.hrefs import absolute_href, is_remote

# Source types this spec version defines. A document may carry others, which
# the reader keeps and the plan reports as unsupported.
SOURCE_TYPES = (
    "pmtiles",
    "tilejson",
    "xyz",
    "cog",
    "geojson",
    "geoparquet",
    "flatgeobuf",
    "ogc-tiles",
    "wms",
    "wmts",
    "maplibre-style",
    "local",
)
# Source types that deliver features, so a Style Object applies to them.
DATA_TYPES = ("geojson", "geoparquet", "flatgeobuf")
SPEC_VERSION = "0.1.0"


class DocumentError(ValueError):
    """The bytes are not a Cloud-Native Map document this reader can use."""


@dataclass(frozen=True)
class Source:
    """One layer's data or imagery, a tagged union on ``type``."""

    type: str
    href: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)
    alternates: tuple[Source, ...] = ()

    def get(self, name: str, default: Any = None) -> Any:
        """Return a type-specific source field, such as ``data_type``."""
        return self.extra.get(name, default)

    @property
    def deliveries(self) -> tuple[Source, ...]:
        """Return this source and then its alternates, in the author's order."""
        return (self, *self.alternates)

    def as_dict(self) -> dict[str, Any]:
        """Return the Source Object, alternates and all."""
        written: dict[str, Any] = {"type": self.type}
        # A local source has no href in the spec; the href this reader holds
        # is its own resolution of `name` against the document's directory.
        if self.href is not None and self.type != "local":
            written["href"] = self.href
        written.update(self.extra)
        if self.alternates:
            written["alternates"] = [item.as_dict() for item in self.alternates]
        return written


@dataclass(frozen=True)
class Style:
    """Drawing rules: a referenced MapLibre style, inline layers, or both."""

    href: str | None = None
    layers: tuple[dict[str, Any], ...] = ()


@dataclass(frozen=True)
class Popup:
    """What to show about a feature: ``popup`` on click, ``tooltip`` on hover."""

    attributes: tuple[str, ...]


@dataclass(frozen=True)
class Layer:
    """One map layer: exactly one source, with presentation fields."""

    id: str
    source: Source
    title: str | None = None
    description: str | None = None
    attribution: str | None = None
    bbox: tuple[float, ...] | None = None
    style: Style | None = None
    opacity: float = 1.0
    visible: bool = True
    minzoom: float | None = None
    maxzoom: float | None = None
    slot: str = "below-labels"
    group: str | None = None
    popup: Popup | None = None
    tooltip: Popup | None = None
    highlight: bool = False
    legend: dict[str, Any] | None = None
    provenance: dict[str, Any] | None = None

    @property
    def label(self) -> str:
        """Return the title, or the id when the document gives no title."""
        return self.title or self.id


@dataclass(frozen=True)
class Group:
    """A layer-switcher group."""

    id: str
    title: str | None = None
    visibility_mode: str = "independent"
    parent: str | None = None

    @property
    def exclusive(self) -> bool:
        """Return whether at most one member of the group may be visible."""
        return self.visibility_mode == "exclusive"


@dataclass(frozen=True)
class View:
    """The opening camera: ``bbox``, or ``center`` and ``zoom``.

    ``bbox`` is the viewport-independent spelling and wins when both forms
    are present, per the spec: a document carrying both was re-saved by an
    editor, and the box is the authored intent.
    """

    bbox: tuple[float, ...] | None = None
    center: tuple[float, float] | None = None
    zoom: float | None = None
    bearing: float = 0.0
    pitch: float = 0.0

    @property
    def centred(self) -> bool:
        """Return whether the view carries a usable ``center`` and ``zoom``."""
        return self.center is not None and self.zoom is not None


@dataclass(frozen=True)
class Extent:
    """Constraints on where and how far the reader can navigate.

    The zoom bounds come from ``extent.zoom_range: [min, max]``, both
    inclusive. The 0.1.0 spelling ``minzoom``/``maxzoom`` is read as a
    legacy alias; the export writes only ``zoom_range``.
    """

    bbox: tuple[float, ...] | None = None
    minzoom: float | None = None
    maxzoom: float | None = None

    @property
    def zoom_range(self) -> tuple[float, float] | None:
        """Return ``[min, max]`` when both bounds are present."""
        if self.minzoom is None or self.maxzoom is None:
            return None
        return (self.minzoom, self.maxzoom)


@dataclass(frozen=True)
class MapDocument:
    """The root of a map document."""

    map_version: str
    title: str
    # Where the document lives: its self link, or the URL it was read from.
    # A fork records it as the parent's URL in a derived_from link.
    url: str | None = None
    id: str | None = None
    description: str | None = None
    attribution: str | None = None
    license: str | None = None
    created: str | None = None
    updated: str | None = None
    thumbnail: str | None = None
    keywords: tuple[str, ...] = ()
    extensions: tuple[str, ...] = ()
    projection: str = "EPSG:3857"
    # The Projection Object as given, when the document used the object form.
    projection_info: dict[str, Any] | None = None
    style_spec: dict[str, Any] | None = None
    interaction: dict[str, Any] | None = None
    view: View | None = None
    extent: Extent | None = None
    basemap: Layer | None = None
    layers: tuple[Layer, ...] = ()
    groups: tuple[Group, ...] = ()
    legend: dict[str, Any] | None = None
    links: tuple[dict[str, Any], ...] = ()

    def link(self, rel: str) -> str | None:
        """Return the href of the first link with ``rel``, or None."""
        for item in self.links:
            if item.get("rel") == rel and isinstance(item.get("href"), str):
                return str(item["href"])
        return None

    def group_of(self, layer: Layer) -> Group | None:
        """Return the Group a layer belongs to. A group id that matches none is ignored."""
        return next((group for group in self.groups if group.id == layer.group), None)


def parse(raw: bytes | str, base: str | None = None) -> MapDocument:
    """Read a map document, resolving every relative reference.

    ``base`` is the URL the document came from. A ``self`` link wins over it.

    Raises:
        DocumentError: The JSON is not a map document.
    """
    try:
        data = json.loads(raw)
    except ValueError as error:
        raise DocumentError(f"Not JSON: {error}") from error
    if not isinstance(data, dict):
        raise DocumentError("A map document is a JSON object")
    return from_dict(data, base)


def from_dict(data: dict[str, Any], base: str | None = None) -> MapDocument:
    """Build a MapDocument from parsed JSON.

    Raises:
        DocumentError: A required field is missing or has the wrong type.
    """
    if data.get("type") != "Map":
        raise DocumentError('The "type" field must be "Map"')
    version = data.get("map_version")
    if not isinstance(version, str):
        raise DocumentError('The "map_version" field is required')
    title = data.get("title")
    if not isinstance(title, str):
        raise DocumentError('The "title" field is required')
    links = tuple(item for item in _list(data.get("links")) if isinstance(item, dict))
    root = next(
        (str(item["href"]) for item in links if item.get("rel") == "self" and "href" in item),
        base,
    )
    basemap = data.get("basemap")
    return MapDocument(
        map_version=version,
        title=title,
        url=root,
        id=_text(data.get("id")),
        description=_text(data.get("description")),
        attribution=_text(data.get("attribution")),
        license=_text(data.get("license")),
        created=_text(data.get("created")),
        updated=_text(data.get("updated")),
        thumbnail=_thumbnail(data.get("thumbnail"), root),
        keywords=tuple(str(word) for word in _list(data.get("keywords"))),
        extensions=tuple(str(uri) for uri in _list(data.get("extensions"))),
        projection=_projection_code(data.get("projection")),
        projection_info=(
            data.get("projection") if isinstance(data.get("projection"), dict) else None
        ),
        style_spec=data.get("style_spec") if isinstance(data.get("style_spec"), dict) else None,
        interaction=data.get("interaction") if isinstance(data.get("interaction"), dict) else None,
        view=_view(data.get("view")),
        extent=_extent(data.get("extent")),
        basemap=_layer(basemap, root) if isinstance(basemap, dict) else None,
        layers=tuple(
            _layer(item, root) for item in _list(data.get("layers")) if isinstance(item, dict)
        ),
        groups=tuple(_group(item) for item in _list(data.get("groups")) if isinstance(item, dict)),
        legend=data.get("legend") if isinstance(data.get("legend"), dict) else None,
        links=tuple(_link(item, root) for item in links),
    )


def _projection_code(value: object) -> str:
    """Return the authority code of ``projection``, whichever form it takes.

    The object form's ``code`` wins; the string form is shorthand for it.
    Esri's ``102100`` MUST be read as ``EPSG:3857``, per the spec.
    """
    code = "EPSG:3857"
    if isinstance(value, str) and value:
        code = value
    elif isinstance(value, dict) and isinstance(value.get("code"), str):
        code = value["code"]
    if code.split(":")[-1] == "102100":
        return "EPSG:3857"
    return code


def _link(item: dict[str, Any], base: str | None) -> dict[str, Any]:
    href = item.get("href")
    if isinstance(href, str):
        return {**item, "href": absolute_href(href, base)}
    return dict(item)


def _layer(data: dict[str, Any], base: str | None) -> Layer:
    layer_id = data.get("id")
    if not isinstance(layer_id, str):
        raise DocumentError('Each layer needs an "id"')
    source = data.get("source")
    if not isinstance(source, dict):
        raise DocumentError(f'Layer {layer_id!r} needs a "source"')
    popup, tooltip = _interactions(data)
    return Layer(
        id=layer_id,
        source=_source(source, base, layer_id),
        title=_text(data.get("title")),
        description=_text(data.get("description")),
        attribution=_text(data.get("attribution")),
        bbox=_numbers(data.get("bbox")),
        style=_style(data.get("style"), base),
        opacity=_number(data.get("opacity"), 1.0),
        visible=data.get("visible", True) is not False,
        minzoom=_optional_number(data.get("minzoom")),
        maxzoom=_optional_number(data.get("maxzoom")),
        slot=_text(data.get("slot")) or "below-labels",
        group=_text(data.get("group")),
        popup=popup,
        tooltip=tooltip,
        highlight=data.get("highlight") is True,
        legend=data.get("legend") if isinstance(data.get("legend"), dict) else None,
        provenance=data.get("provenance") if isinstance(data.get("provenance"), dict) else None,
    )


def _source(
    data: dict[str, Any], base: str | None, layer_id: str, *, nested: bool = False
) -> Source:
    kind = data.get("type")
    if not isinstance(kind, str):
        raise DocumentError(f'The source of layer {layer_id!r} needs a "type"')
    href = data.get("href")
    if kind == "local" and href is None:
        # A local source names a file the reader must supply. When the
        # document itself was opened from disk, the file sits beside it.
        name = data.get("name")
        if isinstance(name, str) and name and base is not None and not is_remote(base):
            href = name
    extra = {key: value for key, value in data.items() if key not in {"type", "href", "alternates"}}
    # An alternate carries no alternates of its own, so a nested list is
    # dropped rather than walked.
    alternates: tuple[Source, ...] = ()
    if not nested:
        alternates = tuple(
            _source(item, base, layer_id, nested=True)
            for item in _list(data.get("alternates"))
            if isinstance(item, dict)
        )
    return Source(
        type=kind,
        href=absolute_href(href, base) if isinstance(href, str) else None,
        extra=extra,
        alternates=alternates,
    )


def _thumbnail(value: object, base: str | None) -> str | None:
    """Return the thumbnail reference, resolved unless it is a data URI."""
    if not isinstance(value, str) or not value:
        return None
    if value.startswith("data:"):
        return value
    return absolute_href(value, base)


def _style(data: object, base: str | None) -> Style | None:
    if not isinstance(data, dict):
        return None
    href = data.get("href")
    layers = tuple(item for item in _list(data.get("layers")) if isinstance(item, dict))
    if href is None and not layers:
        return None
    return Style(href=absolute_href(href, base) if isinstance(href, str) else None, layers=layers)


def _interactions(data: dict[str, Any]) -> tuple[Popup | None, Popup | None]:
    """Return a layer's (popup, tooltip).

    ``popup.trigger`` is removed from the spec; the 0.1.0 spelling is read
    as a legacy alias, so ``trigger: "hover"`` becomes the tooltip.
    """
    raw_popup = data.get("popup")
    popup = _popup(raw_popup) if isinstance(raw_popup, dict) else None
    raw_tooltip = data.get("tooltip")
    tooltip = _popup(raw_tooltip) if isinstance(raw_tooltip, dict) else None
    if (
        popup is not None
        and tooltip is None
        and isinstance(raw_popup, dict)
        and raw_popup.get("trigger") == "hover"
    ):
        return None, popup
    return popup, tooltip


def _popup(data: dict[str, Any]) -> Popup | None:
    attributes = tuple(str(name) for name in _list(data.get("attributes")))
    if not attributes:
        return None
    return Popup(attributes=attributes)


def _group(data: dict[str, Any]) -> Group:
    group_id = data.get("id")
    if not isinstance(group_id, str):
        raise DocumentError('Each group needs an "id"')
    return Group(
        id=group_id,
        title=_text(data.get("title")),
        visibility_mode=_text(data.get("visibility_mode")) or "independent",
        parent=_text(data.get("parent")),
    )


def _view(data: object) -> View | None:
    """Return the opening camera: either form is enough, and ``bbox`` wins."""
    if not isinstance(data, dict):
        return None
    bbox = _numbers(data.get("bbox"))
    if bbox is not None and len(bbox) not in {4, 6}:
        bbox = None
    center = _numbers(data.get("center"))
    zoom = _optional_number(data.get("zoom"))
    centred = center is not None and len(center) >= 2 and zoom is not None
    if bbox is None and not centred:
        return None
    return View(
        bbox=bbox,
        center=(center[0], center[1]) if centred and center is not None else None,
        zoom=zoom if centred else None,
        bearing=_number(data.get("bearing"), 0.0),
        pitch=_number(data.get("pitch"), 0.0),
    )


def _extent(data: object) -> Extent | None:
    if not isinstance(data, dict):
        return None
    pair = _numbers(data.get("zoom_range"))
    minzoom: float | None
    maxzoom: float | None
    if pair is not None and len(pair) == 2:
        minzoom, maxzoom = pair
    else:
        # The 0.1.0 spelling, read as a legacy alias and never written back.
        minzoom = _optional_number(data.get("minzoom"))
        maxzoom = _optional_number(data.get("maxzoom"))
    return Extent(bbox=_numbers(data.get("bbox")), minzoom=minzoom, maxzoom=maxzoom)


def _list(value: object) -> list[Any]:
    return list(value) if isinstance(value, list) else []


def _text(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _number(value: object, default: float) -> float:
    return (
        float(value) if isinstance(value, int | float) and not isinstance(value, bool) else default
    )


def _optional_number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value)


def _numbers(value: object) -> tuple[float, ...] | None:
    if not isinstance(value, list) or not value:
        return None
    if not all(isinstance(item, int | float) and not isinstance(item, bool) for item in value):
        return None
    return tuple(float(item) for item in value)


def bbox_2d(bbox: tuple[float, ...] | None) -> tuple[float, float, float, float] | None:
    """Return the horizontal part of a STAC bbox of 4 or 6 numbers."""
    if bbox is None:
        return None
    if len(bbox) == 4:
        return (bbox[0], bbox[1], bbox[2], bbox[3])
    if len(bbox) == 6:
        return (bbox[0], bbox[1], bbox[3], bbox[4])
    return None
