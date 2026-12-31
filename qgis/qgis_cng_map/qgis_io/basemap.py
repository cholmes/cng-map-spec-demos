"""Draw a ``maplibre-style`` basemap in QGIS, as far as QGIS can.

QGIS renders no MapLibre style document. It does render one vector tile
layer per tiled source with ``QgsMapBoxGlStyleConverter``, which is what this
module builds. A style whose sources QGIS cannot read leaves the map with no
basemap, and the caller may put an XYZ layer there instead.
"""

from __future__ import annotations

from typing import Any

from qgis.core import (
    QgsMapBoxGlStyleConversionContext,
    QgsMapBoxGlStyleConverter,
    QgsMapLayer,
    QgsVectorTileLayer,
)

from qgis_cng_map.core.document import Source
from qgis_cng_map.core.maplibre import PMTILES_SCHEME, StyleSource, split
from qgis_cng_map.core.tiles import from_tilejson
from qgis_cng_map.qgis_io.layers import Built, LayerError, tile_uri
from qgis_cng_map.qgis_io.network import FetchError, fetch_json

# The XYZ layer the plugin offers when a style's sources cannot be read.
FALLBACK_TEMPLATE = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
FALLBACK_ATTRIBUTION = "© OpenStreetMap contributors"


def build(source: Source, title: str, *, basemap: bool = True) -> Built:
    """Return the layers of a ``maplibre-style`` source.

    A ``maplibre-style`` source is a legal overlay as well as a basemap, and
    an overlay drops the style's ``background`` layer.

    Raises:
        LayerError: The style cannot be read, or holds no source QGIS can draw.
    """
    if not source.href:
        raise LayerError("A maplibre-style source has no href.")
    try:
        style = fetch_json(source.href)
    except FetchError as error:
        raise LayerError(str(error)) from error
    parts = split(style, source.href, basemap=basemap)
    built = Built(mapping="MapLibre style, converted per tiled source")
    built.notes.extend(parts.notes)
    for style_source in parts.sources:
        if style_source.id not in parts.by_source:
            continue
        layer, note = _layer(style_source, parts.by_source[style_source.id], title, built)
        if note is not None:
            built.notes.append(note)
        if layer is not None:
            built.layers.append(layer)
    if not built.layers:
        raise LayerError(
            f"QGIS cannot draw the style at {source.href}: "
            + "; ".join(built.notes or ["no source QGIS reads"])
        )
    built.vector_tiles = any(isinstance(layer, QgsVectorTileLayer) for layer in built.layers)
    built.notes.append(
        "QGIS draws no MapLibre style document. The plugin built one layer per tiled source and "
        "converted the style layers with QGIS's own MapBox GL converter, so sprites, fonts, "
        "label placement and expression-driven paint are approximate."
    )
    return built


def _layer(
    style_source: StyleSource, style: dict[str, Any], title: str, built: Built
) -> tuple[QgsMapLayer | None, str | None]:
    template = _template(style_source)
    if template is None:
        return None, (
            f"Source {style_source.id!r} of the basemap style reads "
            f"{style_source.url or style_source.tiles or 'nothing'}, which QGIS cannot open."
        )
    name = f"{title} — {style_source.id}" if len(style.get("layers", [])) else title
    uri = tile_uri(template, style_source.minzoom, style_source.maxzoom)
    if style_source.vector:
        layer: QgsMapLayer = QgsVectorTileLayer(uri, name)
        if not layer.isValid():
            return None, f"QGIS could not open the vector tiles at {template}."
        notes = apply_style(layer, style)
        built.notes.extend(notes)
    else:
        from qgis.core import QgsRasterLayer

        layer = QgsRasterLayer(uri, name, "wms")
        if not layer.isValid():
            return None, f"QGIS could not open the raster tiles at {template}."
    if style_source.attribution:
        layer.setAttribution(style_source.attribution)
    return layer, None


def _template(style_source: StyleSource) -> str | None:
    """Return the XYZ template of a style source, following a TileJSON url."""
    for template in style_source.tiles:
        if template.startswith(PMTILES_SCHEME):
            return None
        if "{z}" in template:
            return template
    url = style_source.url
    if url is None or url.startswith(PMTILES_SCHEME):
        return None
    try:
        tiles = from_tilejson(fetch_json(url), url)
    except FetchError:
        return None
    return tiles.template if tiles is not None else None


def apply_style(layer: QgsVectorTileLayer, style: dict[str, Any]) -> list[str]:
    """Convert the style layers of one source onto a vector tile layer."""
    converter = QgsMapBoxGlStyleConverter()
    context = QgsMapBoxGlStyleConversionContext()
    converter.convert(style, context)
    renderer = converter.renderer()
    if renderer is not None:
        layer.setRenderer(renderer)
        layer.setLabeling(converter.labeling())
    notes = [str(warning) for warning in context.warnings()]
    if converter.errorMessage():
        notes.append(str(converter.errorMessage()))
    return notes[:5]


def fallback(title: str = "OpenStreetMap") -> Built:
    """Return a plain XYZ basemap, for a style QGIS cannot draw."""
    from qgis.core import QgsRasterLayer

    layer = QgsRasterLayer(tile_uri(FALLBACK_TEMPLATE, 0, 19), title, "wms")
    if not layer.isValid():
        raise LayerError("QGIS could not open the OpenStreetMap tiles.")
    layer.setAttribution(FALLBACK_ATTRIBUTION)
    return Built(
        layers=[layer],
        mapping="OpenStreetMap XYZ layer, in place of the document's basemap",
        notes=[
            "The document's basemap style could not be drawn, so the plugin added "
            "OpenStreetMap tiles. The map no longer shows what the document asked for.",
        ],
    )
