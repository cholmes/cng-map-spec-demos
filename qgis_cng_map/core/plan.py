"""Turn a map document into the order, visibility and scales QGIS needs.

Everything here is arithmetic on the document: the layer order, the
exclusive-group rule, and the zoom-to-scale conversion. ``qgis_io.project``
executes the plan.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from qgis_cng_map.core.document import Group, Layer, MapDocument, bbox_2d
from qgis_cng_map.core.zoom import scale_range

# What QGIS does with each source type. A type absent from this table is
# unknown to this plugin and its layer is skipped.
SUPPORT = {
    "xyz": "XYZ tile layer (raster), or a vector tile layer when format is mvt",
    "wms": "WMS raster layer",
    "wmts": "WMTS raster layer",
    "cog": "GDAL raster layer over /vsicurl",
    "geojson": "OGR vector layer",
    "flatgeobuf": "OGR vector layer over /vsicurl",
    "geoparquet": "OGR vector layer over /vsicurl (needs the Parquet driver)",
    "tilejson": "XYZ layer built from the TileJSON tile template",
    "ogc-tiles": "XYZ layer built from the tileset's item template",
    "pmtiles": "GDAL PMTiles layer (raster), or OGR features (vector)",
    "maplibre-style": "one vector tile layer per tiled source, style converted",
}


@dataclass
class Entry:
    """One layer to build, with the QGIS values it needs."""

    layer: Layer
    basemap: bool = False
    visible: bool = True
    group: Group | None = None
    min_scale: float | None = None
    max_scale: float | None = None
    supported: bool = True
    notes: list[str] = field(default_factory=list)

    @property
    def bbox(self) -> tuple[float, float, float, float] | None:
        """Return the layer's own extent in WGS 84."""
        return bbox_2d(self.layer.bbox)


@dataclass
class Plan:
    """A whole document, ready to build: entries run bottom to top."""

    document: MapDocument
    entries: list[Entry] = field(default_factory=list)
    latitude: float = 0.0
    notes: list[str] = field(default_factory=list)

    @property
    def extent_bbox(self) -> tuple[float, float, float, float] | None:
        """Return the document's navigation extent, or the union of layer extents."""
        if self.document.extent is not None:
            wide = bbox_2d(self.document.extent.bbox)
            if wide is not None:
                return wide
        boxes = [entry.bbox for entry in self.entries if entry.bbox is not None]
        if not boxes:
            return None
        return (
            min(box[0] for box in boxes),
            min(box[1] for box in boxes),
            max(box[2] for box in boxes),
            max(box[3] for box in boxes),
        )


def reference_latitude(document: MapDocument) -> float:
    """Return the latitude at which zooms convert to scales.

    The spec's conversion is evaluated at ``view.center``, else at the centre
    of the extent, else at the equator.
    """
    if document.view is not None:
        return document.view.center[1]
    if document.extent is not None:
        box = bbox_2d(document.extent.bbox)
        if box is not None:
            return (box[1] + box[3]) / 2.0
    boxes = [bbox_2d(layer.bbox) for layer in document.layers]
    present = [box for box in boxes if box is not None]
    if present:
        return sum((box[1] + box[3]) / 2.0 for box in present) / len(present)
    return 0.0


def build(document: MapDocument) -> Plan:
    """Return the plan for a document: entries bottom to top, basemap first."""
    latitude = reference_latitude(document)
    plan = Plan(document=document, latitude=latitude)
    if document.projection != "EPSG:3857":
        plan.notes.append(
            f"The document asks for {document.projection}. QGIS uses it as the project CRS, "
            "but every zoom stays a WebMercatorQuad zoom, so the scale limits are unchanged."
        )
    if document.basemap is not None:
        plan.entries.append(_entry(document.basemap, document, latitude, basemap=True))
    visible = _exclusive_visibility(document)
    for layer in document.layers:
        entry = _entry(layer, document, latitude)
        entry.visible = visible[layer.id]
        plan.entries.append(entry)
    if any(layer.slot == "above-labels" for layer in document.layers):
        plan.notes.append(
            "Some layers ask for the above-labels slot. QGIS has no basemap label boundary, "
            "so every overlay draws above the whole basemap."
        )
    return plan


def _entry(layer: Layer, document: MapDocument, latitude: float, *, basemap: bool = False) -> Entry:
    group = document.group_of(layer) if not basemap else None
    minzoom = None if basemap else layer.minzoom
    maxzoom = None if basemap else layer.maxzoom
    out, into = scale_range(minzoom, maxzoom, latitude)
    entry = Entry(
        layer=layer,
        basemap=basemap,
        visible=layer.visible,
        group=group,
        min_scale=out,
        max_scale=into,
        supported=layer.source.type in SUPPORT,
    )
    if not entry.supported:
        entry.notes.append(
            f"Source type {layer.source.type!r} is not one this plugin reads; the layer is skipped."
        )
    if layer.group is not None and group is None:
        entry.notes.append(
            f"Group {layer.group!r} matches no Group Object, so the layer is ungrouped."
        )
    if basemap and (layer.minzoom is not None or layer.maxzoom is not None):
        entry.notes.append("minzoom and maxzoom are ignored on the basemap, per the spec.")
    return entry


def _exclusive_visibility(document: MapDocument) -> dict[str, bool]:
    """Return each layer's opening visibility after the exclusive-group rule.

    In an exclusive group the last visible member in ``layers`` order wins.
    """
    visible = {layer.id: layer.visible for layer in document.layers}
    for group in document.groups:
        if not group.exclusive:
            continue
        members = [layer for layer in document.layers if layer.group == group.id]
        shown = [layer for layer in members if layer.visible]
        for layer in shown[:-1]:
            visible[layer.id] = False
    return visible
