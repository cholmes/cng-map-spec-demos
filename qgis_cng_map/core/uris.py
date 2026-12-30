"""Read a QGIS layer source string back into a Source Object.

The parser is text-only, so the export tests run without QGIS. QGIS writes a
raster tile or service layer as ``key=value`` pairs, and a file layer as a
GDAL or OGR path.
"""

from __future__ import annotations

from urllib.parse import parse_qsl, unquote

from qgis_cng_map.core.export import SourceDraft
from qgis_cng_map.core.hrefs import extension, is_remote

# The file extensions of each source type that holds features or pixels.
FILE_TYPES = {
    "tif": "cog",
    "tiff": "cog",
    "geojson": "geojson",
    "json": "geojson",
    "fgb": "flatgeobuf",
    "parquet": "geoparquet",
    "geoparquet": "geoparquet",
    "pmtiles": "pmtiles",
}
RASTER_FORMATS = {"png", "jpg", "jpeg", "webp", "avif"}


def parse(provider: str, source: str) -> tuple[SourceDraft | None, str | None]:
    """Return the Source Object of a QGIS layer, and a note when something is lost."""
    if provider in {"wms", "wmts"}:
        return _service(source)
    if provider in {"vectortile", "xyzvectortiles"}:
        return _vector_tiles(source)
    if provider in {"gdal", "ogr"}:
        return _file(source)
    return None, f"QGIS provider {provider!r} has no source type in this spec version."


def _params(source: str) -> dict[str, str]:
    return dict(parse_qsl(source, keep_blank_values=True))


def _service(source: str) -> tuple[SourceDraft | None, str | None]:
    params = _params(source)
    url = unquote(params.get("url", ""))
    if not url:
        return None, "The layer has no service URL."
    if params.get("type") == "xyz":
        return _xyz(url, params), None
    if params.get("tileMatrixSet") or params.get("type") == "wmts":
        extra: dict[str, object] = {"layer": params.get("layers", "")}
        if params.get("tileMatrixSet"):
            extra["tile_matrix_set"] = params["tileMatrixSet"]
        if params.get("styles"):
            extra["style"] = params["styles"]
        return SourceDraft(type="wmts", href=url, extra=extra), None
    layers = [name for name in params.get("layers", "").split(",") if name]
    if not layers:
        return None, "The WMS layer names no layer."
    extra = {"layers": layers}
    if params.get("styles"):
        extra["styles"] = [name for name in params["styles"].split(",") if name]
    if params.get("format"):
        extra["format"] = params["format"]
    return SourceDraft(type="wms", href=url, extra=extra), None


def _xyz(url: str, params: dict[str, str]) -> SourceDraft:
    extra: dict[str, object] = {}
    suffix = extension(url.replace("{z}", "0").replace("{x}", "0").replace("{y}", "0"))
    if suffix in RASTER_FORMATS:
        extra["format"] = "jpeg" if suffix == "jpg" else suffix
    if params.get("zmin"):
        extra["min_tile_zoom"] = int(params["zmin"])
    if params.get("zmax"):
        extra["max_tile_zoom"] = int(params["zmax"])
    return SourceDraft(type="xyz", href=url, extra=extra)


def _vector_tiles(source: str) -> tuple[SourceDraft | None, str | None]:
    params = _params(source)
    url = unquote(params.get("url", ""))
    if not url or "{z}" not in url:
        return None, "The vector tile layer reads no tile template this spec can write."
    extra: dict[str, object] = {"format": "mvt"}
    if params.get("zmin"):
        extra["min_tile_zoom"] = int(params["zmin"])
    if params.get("zmax"):
        extra["max_tile_zoom"] = int(params["zmax"])
    return SourceDraft(type="xyz", href=url, extra=extra), None


def _file(source: str) -> tuple[SourceDraft | None, str | None]:
    path = source.split("|", 1)[0]
    href = path
    for prefix in ("/vsicurl/", "/vsis3/", "/vsigs/"):
        if path.startswith(prefix):
            href = path[len(prefix) :]
            break
    suffix = extension(href)
    kind = FILE_TYPES.get(suffix)
    if kind is None:
        if not is_remote(href):
            # A local file of any format can still be a `local` source in a
            # working document; the export decides whether to keep it.
            return SourceDraft(type="local", href=href), None
        return None, f"A .{suffix or '?'} file has no source type in this spec version."
    extra: dict[str, object] = {}
    if kind == "pmtiles":
        extra["data_type"] = "vector"
    return SourceDraft(type=kind, href=href, extra=extra), None
