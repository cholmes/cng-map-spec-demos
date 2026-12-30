"""Convert between WebMercatorQuad zoom levels and QGIS scale denominators.

The spec defines every zoom field against WebMercatorQuad and gives the
resolution formula in its inline-profile section:
``resolution = 156543.03392 * cos(latitude) / 2^zoom`` in ground metres per
CSS pixel. QGIS has no zoom: a layer and the canvas both work in scale
denominators. A denominator is a resolution divided by the size of one
screen pixel on the ground, for which this module uses the OGC value of
0.28 mm that QGIS's own scale bar and WMS/WMTS code assume.
"""

from __future__ import annotations

import math

# Ground metres per CSS pixel at zoom 0 on the equator (WebMercatorQuad).
ZOOM_ZERO_RESOLUTION = 156543.03392
# The OGC "standardized rendering pixel size": 0.28 mm, in metres.
OGC_PIXEL_SIZE = 0.00028
# WebMercatorQuad stops here. A latitude past it has no tiles.
MAX_LATITUDE = 85.051129


def resolution(zoom: float, latitude: float = 0.0) -> float:
    """Return ground metres per pixel at ``zoom``, at ``latitude``."""
    clamped = max(-MAX_LATITUDE, min(MAX_LATITUDE, latitude))
    return ZOOM_ZERO_RESOLUTION * math.cos(math.radians(clamped)) / (2.0**zoom)


def zoom_for_resolution(metres_per_pixel: float, latitude: float = 0.0) -> float:
    """Return the zoom whose resolution at ``latitude`` is ``metres_per_pixel``."""
    if metres_per_pixel <= 0:
        raise ValueError("A resolution is a positive number of metres per pixel")
    clamped = max(-MAX_LATITUDE, min(MAX_LATITUDE, latitude))
    at_zoom_zero = ZOOM_ZERO_RESOLUTION * math.cos(math.radians(clamped))
    return math.log2(at_zoom_zero / metres_per_pixel)


def scale_for_zoom(zoom: float, latitude: float = 0.0) -> float:
    """Return the QGIS scale denominator of ``zoom`` at ``latitude``."""
    return resolution(zoom, latitude) / OGC_PIXEL_SIZE


def zoom_for_scale(scale: float, latitude: float = 0.0) -> float:
    """Return the zoom of a QGIS scale denominator at ``latitude``."""
    if scale <= 0:
        raise ValueError("A scale denominator is a positive number")
    return zoom_for_resolution(scale * OGC_PIXEL_SIZE, latitude)


def scale_range(
    minzoom: float | None, maxzoom: float | None, latitude: float = 0.0
) -> tuple[float | None, float | None]:
    """Return the (zoomed-out, zoomed-in) scale limits of a zoom range.

    The first value is QGIS's "minimum scale" (the largest denominator, the
    most zoomed-out view at which the layer still draws) and comes from the
    spec's ``minzoom``; the second is QGIS's "maximum scale" and comes from
    ``maxzoom``. Both spec bounds are half-open against zoom, which QGIS
    cannot express, so the conversion is exact only at the boundaries.
    """
    out = scale_for_zoom(minzoom, latitude) if minzoom is not None else None
    into = scale_for_zoom(maxzoom, latitude) if maxzoom is not None else None
    return out, into


def zoom_range(
    min_scale: float | None, max_scale: float | None, latitude: float = 0.0
) -> tuple[float | None, float | None]:
    """Return the (minzoom, maxzoom) of a QGIS scale range, rounded to integers.

    ``min_scale`` is QGIS's most zoomed-out limit, so it gives ``minzoom``.
    Zooms round to whole levels, because the spec's fields are tile zooms.
    """
    minzoom = round(zoom_for_scale(min_scale, latitude)) if min_scale else None
    maxzoom = round(zoom_for_scale(max_scale, latitude)) if max_scale else None
    if minzoom is not None:
        minzoom = max(0, min(24, minzoom))
    if maxzoom is not None:
        maxzoom = max(0, min(24, maxzoom))
    if minzoom is not None and maxzoom is not None and maxzoom <= minzoom:
        maxzoom = minzoom + 1
    return minzoom, maxzoom
