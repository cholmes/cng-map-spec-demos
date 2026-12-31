"""Turn a Source Object into QGIS layers."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from qgis.core import (
    QgsDataSourceUri,
    QgsMapLayer,
    QgsRasterLayer,
    QgsVectorLayer,
    QgsVectorTileLayer,
)

from qgis_cng_map.core.document import Source
from qgis_cng_map.core.hrefs import extension, is_remote, vsicurl_path
from qgis_cng_map.core.tiles import (
    XYZ_MATRIX_SETS,
    TileSet,
    capabilities_url,
    from_ogc_tileset,
    from_tilejson,
    xyz_template,
)
from qgis_cng_map.qgis_io.cog import apply_render_parameters
from qgis_cng_map.qgis_io.crs import WEB_MERCATOR
from qgis_cng_map.qgis_io.network import FetchError, fetch_json

# Raster tile formats a source may declare. Anything else is vector.
RASTER_FORMATS = ("png", "jpeg", "jpg", "webp", "avif")


class LayerError(RuntimeError):
    """QGIS could not open the source as a layer."""


class LayerSkippedError(LayerError):
    """The layer is to be reported ``skipped``, not ``failed``.

    The spec splits these: ``failed`` is a fact about the server, ``skipped``
    a fact about the client — something this client cannot or must not draw,
    so it must not be reported as a load failure.
    """


class SourceUnavailableError(LayerSkippedError):
    """The source was never attempted: nothing here can supply the data.

    A ``local`` file that is not on this machine is the canonical case.
    """


@dataclass
class Built:
    """The layers one source became, and what was lost on the way."""

    layers: list[QgsMapLayer] = field(default_factory=list)
    mapping: str = ""
    notes: list[str] = field(default_factory=list)
    vector_tiles: bool = False


def build(source: Source, title: str) -> Built:
    """Return the QGIS layers of one source.

    Raises:
        LayerError: QGIS cannot open the source.
    """
    kind = source.type
    if kind == "xyz":
        return _xyz(source, title)
    if kind == "tilejson":
        return _from_tileset(*_tilejson(source), title=title, label="TileJSON")
    if kind == "ogc-tiles":
        return _from_tileset(*_ogc_tiles(source), title=title, label="OGC API — Tiles")
    if kind == "wms":
        return _wms(source, title)
    if kind == "wmts":
        return _wmts(source, title)
    if kind == "cog":
        return _cog(source, title)
    if kind in {"geojson", "flatgeobuf", "geoparquet"}:
        return _features(source, title)
    if kind == "pmtiles":
        return _pmtiles(source, title)
    if kind == "local":
        return _local(source, title)
    raise LayerError(f"This plugin has no reader for a {kind!r} source.")


def _require_href(source: Source) -> str:
    if not source.href:
        raise LayerError(f"The {source.type!r} source has no href.")
    return source.href


def tile_uri(template: str, minzoom: int | None, maxzoom: int | None) -> str:
    """Return the QGIS URI of an XYZ tile template."""
    uri = QgsDataSourceUri()
    uri.setParam("type", "xyz")
    uri.setParam("url", template)
    uri.setParam("zmin", str(minzoom if minzoom is not None else 0))
    uri.setParam("zmax", str(maxzoom if maxzoom is not None else 22))
    return bytes(uri.encodedUri()).decode()


def tile_layer(tiles: TileSet, title: str) -> Built:
    """Return a raster or vector tile layer for one XYZ template."""
    uri = tile_uri(tiles.template, tiles.minzoom, tiles.maxzoom)
    if tiles.vector:
        layer: QgsMapLayer = QgsVectorTileLayer(uri, title)
        mapping = "vector tile layer (XYZ)"
    else:
        layer = QgsRasterLayer(uri, title, "wms")
        mapping = "XYZ raster layer"
    if not layer.isValid():
        raise LayerError(f"QGIS could not open the tiles at {tiles.template}")
    if tiles.attribution:
        layer.setAttribution(tiles.attribution)
    return Built(layers=[layer], mapping=mapping, vector_tiles=tiles.vector)


def _xyz(source: Source, title: str) -> Built:
    href = _require_href(source)
    declared = str(source.get("format") or "").lower()
    tiles = TileSet(
        template=href,
        minzoom=_whole(source.get("min_tile_zoom")),
        maxzoom=_whole(source.get("max_tile_zoom")),
        vector=declared == "mvt",
    )
    built = tile_layer(tiles, title)
    if source.get("scheme") == "tms":
        built.notes.append(
            "The source uses the TMS scheme. QGIS reads XYZ only, so the tiles are flipped "
            "vertically; no QGIS option fixes it."
        )
    if source.get("servers"):
        built.notes.append("The {s} server list is ignored; QGIS reads one host.")
    if source.get("bounds"):
        built.notes.append("The source bounds are kept as the layer extent only.")
    return built


def _data_class(tiles: TileSet, source: Source, header: str) -> tuple[TileSet, list[str]]:
    """Settle ``data_type`` against the document's own header, which wins.

    The spec: ``data_type`` is a declaration, not the truth — the archive's or
    document's own header wins at runtime, and a mismatch is a warning, not an
    error. The client renders what the data actually is and says the document
    is wrong.
    """
    declared = str(source.get("data_type") or "").lower()
    if declared not in {"vector", "raster"}:
        return tiles, []
    wanted = declared == "vector"
    if tiles.vector_known:
        if tiles.vector == wanted:
            return tiles, []
        return tiles, [
            f"The source declares data_type {declared!r}, but the {header} says the tiles are "
            f"{'vector' if tiles.vector else 'raster'}. The document is wrong: QGIS draws what "
            "the data is."
        ]
    return (
        TileSet(
            template=tiles.template,
            minzoom=tiles.minzoom,
            maxzoom=tiles.maxzoom,
            bounds=tiles.bounds,
            vector=wanted,
            attribution=tiles.attribution,
        ),
        [],
    )


def _tilejson(source: Source) -> tuple[TileSet, list[str]]:
    href = _require_href(source)
    try:
        document = fetch_json(href)
    except FetchError as error:
        raise LayerError(str(error)) from error
    tiles = from_tilejson(document, href)
    if tiles is None:
        raise LayerError(f"{href} has no tile template.")
    return _data_class(tiles, source, "TileJSON's own vector_layers")


def _ogc_tiles(source: Source) -> tuple[TileSet, list[str]]:
    href = _require_href(source)
    matrix_set = str(source.get("tile_matrix_set") or "WebMercatorQuad")
    if matrix_set not in XYZ_MATRIX_SETS:
        # The spec: a client without a real tile-matrix-set implementation
        # reports the layer skipped naming the set, rather than drawing its
        # tiles in the wrong places on the XYZ grid.
        raise LayerSkippedError(
            f"The tileset uses tile matrix set {matrix_set!r}, which is not "
            "WebMercatorQuad-like. QGIS has no OGC API — Tiles provider, and reading its "
            "tiles on the XYZ grid would draw them in the wrong places, so the layer is "
            "skipped."
        )
    try:
        document = fetch_json(href)
    except FetchError as error:
        raise LayerError(str(error)) from error
    tiles = from_ogc_tileset(document, href, matrix_set)
    if tiles is None:
        # The spec: the template lives in the tileset's templated item link,
        # and a client MUST NOT guess a tile path from href when none exists.
        raise LayerSkippedError(
            f"{href} names no templated item link that fits the XYZ grid. The spec forbids "
            "guessing a tile path from the href, so the layer is skipped."
        )
    return _data_class(tiles, source, "tileset's own dataType")


def _from_tileset(tiles: TileSet, notes: list[str], *, title: str, label: str) -> Built:
    built = tile_layer(tiles, title)
    built.mapping = f"{label} read as an {built.mapping}"
    built.notes.extend(notes)
    built.notes.append(
        f"QGIS has no {label} provider. The plugin read the document and built an XYZ layer "
        "from its tile template, so any limit the service states beyond zoom levels is lost."
    )
    return built


def _wms(source: Source, title: str) -> Built:
    href = _require_href(source)
    layers = [str(name) for name in (source.get("layers") or [])]
    if not layers:
        raise LayerError("A wms source must name its layers.")
    styles = [str(name) for name in (source.get("styles") or [])]
    uri = QgsDataSourceUri()
    uri.setParam("url", href)
    uri.setParam("format", str(source.get("format") or "image/png"))
    uri.setParam("crs", WEB_MERCATOR)
    for name in layers:
        uri.setParam("layers", name)
    for name in styles or [""] * len(layers):
        uri.setParam("styles", name)
    layer = QgsRasterLayer(bytes(uri.encodedUri()).decode(), title, "wms")
    if not layer.isValid():
        raise LayerError(f"QGIS could not open the WMS at {href}: {layer.error().summary()}")
    built = Built(layers=[layer], mapping="WMS raster layer")
    if source.get("dimensions"):
        built.notes.append("WMS dimensions are not applied; QGIS asks for the service default.")
    if source.get("transparent") is False:
        built.notes.append("transparent=false is ignored; QGIS asks for a transparent image.")
    return built


def _wmts(source: Source, title: str) -> Built:
    """Open a ``wmts`` source, preferring its ``template`` to its capabilities.

    The spec: ``href`` is the GetCapabilities URL, and ``template`` is the way
    out of fetching it — a client with one SHOULD use it and skip the
    capabilities document.
    """
    name = str(source.get("layer") or "")
    if not name:
        raise LayerError("A wmts source must name its layer.")
    declared = str(source.get("template") or "")
    if declared:
        template = xyz_template(declared)
        if template is None:
            raise LayerError(
                f"The wmts template {declared!r} is not XYZ-shaped. QGIS reads a "
                "{z}/{x}/{y} template or a GetCapabilities document, and this is neither."
            )
        built = tile_layer(TileSet(template=template), title)
        built.mapping = "WMTS RESTful template read as an " + built.mapping
        built.notes.append(
            "The source supplies a RESTful tile template, so the plugin built an XYZ layer from "
            "it and fetched no capabilities document. Any limit the service states — zoom "
            "range, tile matrix set, dimensions — is unknown to QGIS as a result."
        )
        if source.get("dimensions"):
            built.notes.append("WMTS dimensions are not applied.")
        return built
    href = _require_href(source)
    uri = QgsDataSourceUri()
    uri.setParam("url", capabilities_url(href))
    uri.setParam("layers", name)
    uri.setParam("styles", str(source.get("style") or ""))
    uri.setParam("format", str(source.get("format") or "image/png"))
    uri.setParam("crs", WEB_MERCATOR)
    uri.setParam("tileMatrixSet", str(source.get("tile_matrix_set") or "WebMercatorQuad"))
    layer = QgsRasterLayer(bytes(uri.encodedUri()).decode(), title, "wms")
    built = Built(layers=[layer], mapping="WMTS raster layer")
    if not layer.isValid():
        raise LayerError(
            f"QGIS could not open the WMTS at {href}: {layer.error().summary()}. The spec makes "
            "href the GetCapabilities URL; publishing a template would let the plugin skip the "
            "capabilities document altogether."
        )
    if not source.get("format"):
        built.notes.append(
            "The source names no format, so the plugin asked for image/png in the stated tile "
            "matrix set; a service that does not offer it refuses the request."
        )
    if source.get("dimensions"):
        built.notes.append("WMTS dimensions are not applied.")
    return built


def _cog(source: Source, title: str) -> Built:
    href = _require_href(source)
    layer = QgsRasterLayer(vsicurl_path(href), title, "gdal")
    if not layer.isValid():
        raise LayerError(f"QGIS could not open {href}: {layer.error().summary()}")
    notes = apply_render_parameters(layer, source.extra)
    return Built(layers=[layer], mapping="GDAL raster layer", notes=notes)


def _features(source: Source, title: str) -> Built:
    inline = source.get("data")
    if source.type == "geojson" and isinstance(inline, dict):
        import json

        layer = QgsVectorLayer(json.dumps(inline), title, "ogr")
        if not layer.isValid():
            raise LayerError("QGIS could not read the inline GeoJSON of this layer.")
        return Built(layers=[layer], mapping="OGR vector layer from inline GeoJSON")
    href = _require_href(source)
    if source.type == "geoparquet" and not _parquet_ready():
        raise LayerError(
            "GDAL in this QGIS has no Parquet driver, so a geoparquet source cannot open. "
            "Install a GDAL build with the Parquet driver."
        )
    path = vsicurl_path(href)
    layer = QgsVectorLayer(path, title, "ogr")
    if not layer.isValid():
        raise LayerError(f"QGIS could not open {href}: {layer.error().summary()}")
    mapping = "OGR vector layer" + (" over /vsicurl" if is_remote(href) else "")
    built = Built(layers=[layer], mapping=mapping)
    if source.type == "geoparquet" and is_remote(href):
        built.notes.append(
            "GDAL reads the whole GeoParquet file over HTTP. The spec has no size hint, so "
            "neither the plugin nor the reader knows the cost before the read."
        )
    return built


def _parquet_ready() -> bool:
    """Return whether GDAL in this QGIS has the Parquet driver."""
    from osgeo import ogr

    return ogr.GetDriverByName("Parquet") is not None


def _pmtiles(source: Source, title: str) -> Built:
    href = _require_href(source)
    declared = str(source.get("data_type") or "").lower()
    path = vsicurl_path(href)
    if declared == "raster":
        layer: QgsMapLayer = QgsRasterLayer(path, title, "gdal")
        if not layer.isValid():
            raise LayerError(f"QGIS could not open {href}: {layer.error().summary()}")
        return Built(layers=[layer], mapping="GDAL PMTiles raster layer")
    vector = QgsVectorLayer(path, title, "ogr")
    if not vector.isValid():
        raise LayerError(
            f"QGIS could not open {href}: {vector.error().summary()}. QGIS has no PMTiles "
            "vector tile provider, so the plugin asks OGR for the archive's features."
        )
    return Built(
        layers=[vector],
        mapping="OGR features from the PMTiles archive",
        notes=[
            "QGIS has no PMTiles vector tile provider. OGR reads the archive as plain features "
            "at one zoom level, so tiled drawing, overzoom and the archive's own zoom limits "
            "are lost. A tile-service delivery of the same data (the spec's missing "
            "source.alternates) would render natively.",
        ],
    )


def _local(source: Source, title: str) -> Built:
    """Open a ``local`` source: the file named beside the document.

    The parser resolved ``name`` against the document's directory into
    ``href``; a file that is not there fails with the name, so the reader is
    told which file to re-supply.

    Raises:
        LayerError: The file is not on this machine, or QGIS cannot read it.
    """
    from qgis_cng_map.core.hrefs import local_path

    name = str(source.get("name") or "")
    path = local_path(source.href) if source.href else None
    if not path or not Path(path).exists():
        raise SourceUnavailableError(
            f"The local file {name or '(unnamed)'!r} is not on this machine; the document "
            "expects the reader to supply it. The layer is skipped, not failed: re-supply the "
            "file beside the document and open it again."
        )
    if extension(path) in {"tif", "tiff", "png", "jpg", "jpeg", "webp"}:
        raster = QgsRasterLayer(path, title, "gdal")
        if raster.isValid():
            return Built(layers=[raster], mapping="GDAL raster layer from a local file")
    vector = QgsVectorLayer(path, title, "ogr")
    if not vector.isValid():
        raise LayerError(f"QGIS could not read the local file {path}: {vector.error().summary()}")
    return Built(layers=[vector], mapping="OGR vector layer from a local file")


def _whole(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return int(value)


def source_extension(source: Source) -> str:
    """Return the file extension of a source's href."""
    return extension(source.href or "")


def layer_fields(layer: QgsMapLayer) -> tuple[str, ...]:
    """Return the attribute names of a vector layer, or nothing."""
    if not isinstance(layer, QgsVectorLayer):
        return ()
    return tuple(str(field.name()) for field in layer.fields())


def as_any(layer: QgsMapLayer) -> Any:
    """Return the layer as an untyped object, for the Qt APIs without stubs."""
    return layer
