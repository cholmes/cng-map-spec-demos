"""Read the tile templates of TileJSON and OGC API — Tiles documents.

QGIS has no provider for either, so both become an XYZ layer. The functions
take the already-fetched JSON, so they stay testable without a network.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from qgis_cng_map.core.hrefs import absolute_href

# The OGC API — Tiles template variables of a WebMercatorQuad tileset, and
# the XYZ variables QGIS reads instead.
_OGC_VARIABLES = {
    "{tileMatrix}": "{z}",
    "{tileRow}": "{y}",
    "{tileCol}": "{x}",
    "{TileMatrix}": "{z}",
    "{TileRow}": "{y}",
    "{TileCol}": "{x}",
}
# Tile matrix sets whose rows and columns are the XYZ grid.
XYZ_MATRIX_SETS = ("WebMercatorQuad", "GoogleMapsCompatible", "WorldCRS84Quad")


@dataclass(frozen=True)
class TileSet:
    """An XYZ tile template with the limits the service declares."""

    template: str
    minzoom: int | None = None
    maxzoom: int | None = None
    bounds: tuple[float, float, float, float] | None = None
    vector: bool = False
    attribution: str | None = None
    # Whether ``vector`` came from the document's own header rather than a
    # guess. The spec makes the header authoritative over a ``data_type``
    # declaration, so a client needs to know which it holds.
    vector_known: bool = False


def from_tilejson(document: dict[str, Any], base: str | None = None) -> TileSet | None:
    """Return the first tile template of a TileJSON document."""
    tiles = document.get("tiles")
    if not isinstance(tiles, list) or not tiles or not isinstance(tiles[0], str):
        return None
    bounds = document.get("bounds")
    return TileSet(
        template=absolute_href(tiles[0], base),
        minzoom=_whole(document.get("minzoom")),
        maxzoom=_whole(document.get("maxzoom")),
        bounds=_bounds(bounds),
        # A TileJSON naming vector_layers is vector, and says so itself. Their
        # absence is not proof of raster, so it leaves data_type to decide.
        vector="vector_layers" in document,
        vector_known="vector_layers" in document,
        attribution=document.get("attribution")
        if isinstance(document.get("attribution"), str)
        else None,
    )


def from_ogc_tileset(
    document: dict[str, Any], base: str | None = None, matrix_set: str = "WebMercatorQuad"
) -> TileSet | None:
    """Return the XYZ template of an OGC API — Tiles tileset document.

    The tileset's ``item`` link carries the template. Its variables are
    rewritten to the XYZ names, which holds only for a tile matrix set whose
    rows and columns are the XYZ grid.
    """
    if matrix_set not in XYZ_MATRIX_SETS:
        return None
    href = _item_link(document)
    if href is None:
        return None
    template = absolute_href(href, base)
    for variable, replacement in _OGC_VARIABLES.items():
        template = template.replace(variable, replacement)
    if "{z}" not in template or "{x}" not in template or "{y}" not in template:
        return None
    limits = _matrix_limits(document)
    vector, known = _is_vector(document)
    return TileSet(
        template=template,
        minzoom=limits[0],
        maxzoom=limits[1],
        bounds=_ogc_bounds(document),
        vector=vector,
        vector_known=known,
    )


def xyz_template(template: str) -> str | None:
    """Return the XYZ form of a tile URL template, or None when it has none.

    A WMTS ``template`` is a RESTful tile URL, spelled either with the OGC
    variables or already XYZ-shaped. Rewriting the former holds for a tile
    matrix set whose rows and columns are the XYZ grid.
    """
    found = template
    for variable, replacement in _OGC_VARIABLES.items():
        found = found.replace(variable, replacement)
    if "{z}" not in found or "{x}" not in found or "{y}" not in found:
        return None
    return found


def _item_link(document: dict[str, Any]) -> str | None:
    links = document.get("links")
    if not isinstance(links, list):
        return None
    for link in links:
        if not isinstance(link, dict) or link.get("rel") != "item":
            continue
        href = link.get("href")
        if isinstance(href, str) and "{" in href:
            return href
    return None


def _matrix_limits(document: dict[str, Any]) -> tuple[int | None, int | None]:
    limits = document.get("tileMatrixSetLimits")
    if not isinstance(limits, list) or not limits:
        return None, None
    levels = [
        _whole(entry.get("tileMatrix"))
        for entry in limits
        if isinstance(entry, dict) and _whole(entry.get("tileMatrix")) is not None
    ]
    numbers = [level for level in levels if level is not None]
    return (min(numbers), max(numbers)) if numbers else (None, None)


def _ogc_bounds(document: dict[str, Any]) -> tuple[float, float, float, float] | None:
    extent = document.get("boundingBox")
    if not isinstance(extent, dict):
        return None
    lower, upper = extent.get("lowerLeft"), extent.get("upperRight")
    if not isinstance(lower, list) or not isinstance(upper, list):
        return None
    if len(lower) < 2 or len(upper) < 2:
        return None
    try:
        return (float(lower[0]), float(lower[1]), float(upper[0]), float(upper[1]))
    except (TypeError, ValueError):
        return None


def _is_vector(document: dict[str, Any]) -> tuple[bool, bool]:
    """Return whether an OGC tileset is vector, and whether it said so itself."""
    kind = document.get("dataType")
    if isinstance(kind, str):
        return kind.lower() == "vector", True
    links = document.get("links")
    if isinstance(links, list):
        for link in links:
            if isinstance(link, dict) and link.get("rel") == "item" and link.get("type"):
                media = str(link["type"])
                return ("mvt" in media or "vnd.mapbox-vector-tile" in media), True
    return False, False


def _whole(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    if isinstance(value, str) and value.isdigit():
        return int(value)
    return None


def _bounds(value: object) -> tuple[float, float, float, float] | None:
    if not isinstance(value, list) or len(value) != 4:
        return None
    try:
        return (float(value[0]), float(value[1]), float(value[2]), float(value[3]))
    except (TypeError, ValueError):
        return None


def capabilities_url(href: str) -> str:
    """Return the WMTS GetCapabilities URL of an endpoint that may be one already."""
    parts = urlsplit(href)
    if parts.query and "request=" in parts.query.lower():
        return href
    if parts.path.lower().endswith((".xml", "/wmtscapabilities.xml")):
        return href
    joiner = "&" if parts.query else "?"
    return f"{href}{joiner}SERVICE=WMTS&REQUEST=GetCapabilities&VERSION=1.0.0"
