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
    QgsProperty,
    QgsSymbolLayer,
    QgsVectorTileLayer,
)

from qgis_cng_map.core import labels as labelling
from qgis_cng_map.core import style as styling
from qgis_cng_map.core.document import Source
from qgis_cng_map.core.maplibre import PMTILES_SCHEME, StyleSource, split, zoom_range
from qgis_cng_map.core.tiles import from_tilejson
from qgis_cng_map.qgis_io import symbology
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
    found = _tiles(style_source)
    if found is None:
        return None, (
            f"Source {style_source.id!r} of the basemap style reads "
            f"{style_source.url or style_source.tiles or 'nothing'}, which QGIS cannot open."
        )
    template, minzoom, maxzoom = found
    name = f"{title} — {style_source.id}" if len(style.get("layers", [])) else title
    uri = tile_uri(template, minzoom, maxzoom)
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


def _tiles(style_source: StyleSource) -> tuple[str, int | None, int | None] | None:
    """Return the XYZ template of a style source and the zoom range it serves.

    The source's own ``minzoom``/``maxzoom`` win; where it declares neither,
    the TileJSON it points at supplies them. ``layers`` already reads a
    TileJSON delivery that way, and this followed the url for its template
    alone, so a basemap claimed a depth its tiles do not go to.
    """
    for template in style_source.tiles:
        if template.startswith(PMTILES_SCHEME):
            return None
        if "{z}" in template:
            return (template, *zoom_range(style_source))
    url = style_source.url
    if url is None or url.startswith(PMTILES_SCHEME):
        return None
    try:
        tiles = from_tilejson(fetch_json(url), url)
    except FetchError:
        return None
    if tiles is None:
        return None
    return (tiles.template, *zoom_range(style_source, tiles))


def apply_style(layer: QgsVectorTileLayer, style: dict[str, Any]) -> list[str]:
    """Convert the style layers of one source onto a vector tile layer."""
    style, label_notes = _readable_labels(style)
    converter = QgsMapBoxGlStyleConverter()
    context = QgsMapBoxGlStyleConversionContext()
    converter.convert(style, context)
    renderer = converter.renderer()
    notes = [str(warning) for warning in context.warnings()]
    if converter.errorMessage():
        notes.append(str(converter.errorMessage()))
    notes = notes[:5]
    if renderer is not None:
        notes.extend(repair_data_colours(renderer, style.get("layers")))
        layer.setRenderer(renderer)
        labeling = converter.labeling()
        if labeling is not None:
            label_notes.extend(repair_label_sizes(labeling, style.get("layers")))
        layer.setLabeling(labeling)
    return notes + label_notes


def _readable_labels(style: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """Return the style with a label layout QGIS's GL converter can read."""
    style_layers = style.get("layers")
    if not isinstance(style_layers, list):
        return style, []
    repaired, notes = labelling.repair(
        [entry for entry in style_layers if isinstance(entry, dict)]
    )
    return {**style, "layers": repaired}, notes


def repair_label_sizes(labeling: Any, style_layers: object) -> list[str]:
    """Give a text size to the label styles QGIS's converter left at zero.

    A Protomaps style sizes a place label by an ``interpolate`` whose stops are
    themselves ``case`` expressions over ``population_rank``. The converter
    writes that interpolation as a data-defined size but leaves the format's
    own size at 0, and a label style whose font size is 0 draws nothing where
    the expression yields nothing. The smallest size the style names is a
    truer stand-in.
    """
    if not isinstance(style_layers, list) or not hasattr(labeling, "styles"):
        return []
    sizes = {
        str(entry["id"]): labelling.text_size(entry.get("layout"))
        for entry in style_layers
        if isinstance(entry, dict) and isinstance(entry.get("id"), str)
    }
    styles = list(labeling.styles())
    repaired: list[str] = []
    for style in styles:
        settings = style.labelSettings()
        text_format = settings.format()
        if text_format.size() > 0:
            continue
        size = sizes.get(style.styleName())
        if size is None:
            continue
        text_format.setSize(size)
        settings.setFormat(text_format)
        style.setLabelSettings(settings)
        repaired.append(style.styleName())
    if repaired:
        labeling.setStyles(styles)
        return [
            f"QGIS's converter left the text size of {len(repaired)} label styles at zero; "
            "the plugin wrote the smallest size each style names."
        ]
    return []


def repair_data_colours(renderer: Any, style_layers: object) -> list[str]:
    """Write the per-feature colours QGIS's own converter cannot drive.

    ``QgsMapBoxGlStyleConverter`` turns a colour read from a feature property
    into nothing usable: an ``interpolate`` leaves a transparent symbol with no
    data-defined colour, and a ``step`` leaves a ``CASE`` whose colour literals
    are empty. Both draw an invisible layer. The document says what the colour
    is, so the plugin writes the QGIS expression itself and replaces whatever
    the converter left on the colour properties.
    """
    if not isinstance(style_layers, list) or not hasattr(renderer, "styles"):
        return []
    wanted = {
        str(entry["id"]): entry
        for entry in style_layers
        if isinstance(entry, dict) and isinstance(entry.get("id"), str)
    }
    styles = list(renderer.styles())
    notes: list[str] = []
    repaired = False
    for style in styles:
        entry = wanted.get(style.styleName())
        if entry is None:
            continue
        kind = str(entry.get("type"))
        key = styling.COLOUR_KEYS.get(kind)
        paint = entry.get("paint")
        if key is None or not isinstance(paint, dict):
            continue
        driven = styling.colour_expression(paint.get(key))
        symbol = style.symbol()
        if driven is None or symbol is None:
            continue
        _drive_colour(symbol, kind, driven)
        style.setSymbol(symbol.clone())
        repaired = True
        notes.append(
            f"{style.styleName()}: QGIS's MapBox GL converter cannot draw a {key} read from "
            f"{driven.attribute!r}, so the plugin wrote the QGIS expression itself"
            + (f" ({driven.note})" if driven.note else "")
            + "."
        )
    if repaired:
        renderer.setStyles(styles)
    return notes


def _drive_colour(symbol: Any, kind: str, driven: styling.DataColour) -> None:
    """Put one colour expression on every symbol layer of a symbol."""
    natural = (
        QgsSymbolLayer.Property.StrokeColor if kind == "line" else QgsSymbolLayer.Property.FillColor
    )
    for sub in symbol.symbolLayers():
        properties = sub.dataDefinedProperties()
        keys = {natural} | {
            key
            for key in (QgsSymbolLayer.Property.FillColor, QgsSymbolLayer.Property.StrokeColor)
            if key in properties.propertyKeys()
        }
        for key in keys:
            sub.setDataDefinedProperty(key, QgsProperty.fromExpression(driven.expression))
        # The converter left the symbol's own colour transparent, which is
        # what the legend swatch and a feature the expression returns nothing
        # for both fall back to. The first stop is a truer stand-in.
        sub.setColor(symbology.colour(driven.base))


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
