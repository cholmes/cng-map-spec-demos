"""The CRSs of a map document: WGS 84 for every bbox, and the document's own."""

from __future__ import annotations

from qgis.core import QgsCoordinateReferenceSystem

WGS84 = "EPSG:4326"
WEB_MERCATOR = "EPSG:3857"


def wgs84() -> QgsCoordinateReferenceSystem:
    """Return a new EPSG:4326 CRS.

    A function, not a constant: a CRS built at import time, before QGIS
    starts, is not valid.
    """
    return QgsCoordinateReferenceSystem(WGS84)


def crs_of(code: str) -> QgsCoordinateReferenceSystem | None:
    """Return the CRS of an authority code such as ``EPSG:3857``, or None."""
    crs = QgsCoordinateReferenceSystem(code)
    return crs if crs.isValid() else None
