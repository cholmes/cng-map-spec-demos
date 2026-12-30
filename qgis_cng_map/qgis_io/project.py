"""Open a map document as QGIS project state."""

from __future__ import annotations

import json
from typing import Any

from qgis.core import (
    QgsCoordinateTransform,
    QgsMapLayer,
    QgsProject,
    QgsRasterLayer,
    QgsRectangle,
    QgsVectorLayer,
    QgsVectorTileLayer,
)

from qgis_cng_map.core import plan as planning
from qgis_cng_map.core import style as styling
from qgis_cng_map.core.document import MapDocument
from qgis_cng_map.core.maplibre import style_layers
from qgis_cng_map.core.report import FAILED, PARTIAL, SKIPPED, LayerReport, Report
from qgis_cng_map.core.zoom import scale_for_zoom
from qgis_cng_map.qgis_io import basemap as basemap_io
from qgis_cng_map.qgis_io import layers as layer_io
from qgis_cng_map.qgis_io import symbology
from qgis_cng_map.qgis_io.crs import crs_of, wgs84
from qgis_cng_map.qgis_io.network import FetchError, fetch_json

# Custom properties that let the export write the layer back as it came in.
LAYER_ID = "cng_map/layer_id"
SLOT = "cng_map/slot"
SOURCE_TYPE = "cng_map/source_type"
SOURCE_HREF = "cng_map/source_href"
# The whole Source Object as JSON, so the export writes back every
# type-specific field the plugin itself does not read.
SOURCE_JSON = "cng_map/source"
BASEMAP = "cng_map/basemap"
# Source types that deliver imagery, where a Style Object is a spec violation.
IMAGERY = ("xyz", "wms", "wmts", "cog", "maplibre-style")


def open_document(
    document: MapDocument,
    project: QgsProject | None = None,
    canvas: Any = None,
    *,
    add_fallback_basemap: bool = True,
) -> Report:
    """Build the project state of ``document``, and report what each layer became."""
    target = project if project is not None else QgsProject.instance()
    report = Report(title=document.title)
    built = planning.build(document)
    report.notes.extend(built.notes)
    target.setTitle(document.title)
    _apply_projection(document, target, report)
    root = target.layerTreeRoot()
    groups: dict[str, Any] = {}
    for entry in built.entries:
        _open_entry(entry, built, target, root, groups, report, fallback=add_fallback_basemap)
    _apply_groups(document, groups)
    _apply_view(document, built, target, canvas, report)
    return report


def _apply_projection(document: MapDocument, project: QgsProject, report: Report) -> None:
    crs = crs_of(document.projection)
    if crs is None:
        report.note(
            f"QGIS does not know the projection {document.projection!r}; the project CRS stays."
        )
        return
    project.setCrs(crs)


def _open_entry(
    entry: planning.Entry,
    built: planning.Plan,
    project: QgsProject,
    root: Any,
    groups: dict[str, Any],
    report: Report,
    *,
    fallback: bool,
) -> None:
    layer = entry.layer
    record = report.add(
        LayerReport(
            layer_id=layer.id,
            title=layer.label,
            source_type=layer.source.type,
            mapping=planning.SUPPORT.get(layer.source.type, "unsupported"),
        )
    )
    for note in entry.notes:
        record.note(note)
    if not entry.supported:
        record.downgrade(SKIPPED)
        return
    try:
        if layer.source.type == "maplibre-style":
            result = basemap_io.build(layer.source, layer.label)
        else:
            result = layer_io.build(layer.source, layer.label)
    except layer_io.LayerError as error:
        record.note(str(error))
        if entry.basemap and fallback:
            try:
                result = basemap_io.fallback()
            except layer_io.LayerError as failure:
                record.note(str(failure))
                record.downgrade(FAILED)
                return
            record.downgrade(PARTIAL)
        else:
            record.downgrade(FAILED)
            return
    record.mapping = result.mapping
    for note in result.notes:
        record.note(note)
    if result.notes:
        record.downgrade(PARTIAL)
    for built_layer in result.layers:
        _finish_layer(built_layer, entry, built, record)
        project.addMapLayer(built_layer, False)
        node = _parent(entry, root, groups).insertLayer(0, built_layer)
        node.setItemVisibilityChecked(entry.visible)


def _parent(entry: planning.Entry, root: Any, groups: dict[str, Any]) -> Any:
    """Return the tree node a layer belongs under, creating its group if needed."""
    if entry.group is None:
        return root
    node = groups.get(entry.group.id)
    if node is None:
        node = root.insertGroup(0, entry.group.title or entry.group.id)
        groups[entry.group.id] = node
    return node


def _finish_layer(
    layer: QgsMapLayer, entry: planning.Entry, built: planning.Plan, record: LayerReport
) -> None:
    """Apply the Layer Object's own fields to a built QGIS layer."""
    source = entry.layer.source
    layer.setCustomProperty(LAYER_ID, entry.layer.id)
    if entry.basemap:
        layer.setCustomProperty(BASEMAP, True)
    layer.setCustomProperty(SLOT, entry.layer.slot)
    layer.setCustomProperty(SOURCE_TYPE, source.type)
    if source.href:
        layer.setCustomProperty(SOURCE_HREF, source.href)
    layer.setCustomProperty(
        SOURCE_JSON,
        json.dumps(
            {"type": source.type, **({"href": source.href} if source.href else {}), **source.extra}
        ),
    )
    if entry.layer.attribution:
        layer.setAttribution(entry.layer.attribution)
    if entry.layer.description:
        layer.setAbstract(entry.layer.description)
    if entry.layer.opacity < 1.0:
        _apply_opacity(layer, entry.layer.opacity, record)
    if entry.min_scale is not None or entry.max_scale is not None:
        layer.setScaleBasedVisibility(True)
        if entry.min_scale is not None:
            layer.setMinimumScale(entry.min_scale)
        if entry.max_scale is not None:
            layer.setMaximumScale(entry.max_scale)
        record.note(
            "Zoom limits became a scale range "
            f"({_scale_text(entry.min_scale)} to {_scale_text(entry.max_scale)}), computed at "
            f"latitude {built.latitude:.3f}. QGIS compares scales, not zooms, so the boundary "
            "moves as the canvas moves north or south."
        )
    _apply_extent(layer, entry, record)
    _apply_style(layer, entry, record)
    _apply_popup(layer, entry, record)


def _scale_text(scale: float | None) -> str:
    return f"1:{scale:,.0f}" if scale is not None else "no limit"


def _apply_opacity(layer: QgsMapLayer, opacity: float, record: LayerReport) -> None:
    setter = getattr(layer, "setOpacity", None)
    if setter is None:
        record.note("QGIS cannot set the opacity of this layer type.")
        return
    setter(opacity)
    record.note(
        "Layer opacity became the QGIS layer opacity, which multiplies the whole layer rather "
        "than each paint property the spec names."
    )


def _apply_extent(layer: QgsMapLayer, entry: planning.Entry, record: LayerReport) -> None:
    box = entry.bbox
    if box is None or not isinstance(layer, QgsVectorTileLayer):
        return
    transform = QgsCoordinateTransform(wgs84(), layer.crs(), QgsProject.instance())
    try:
        layer.setExtent(transform.transformBoundingBox(QgsRectangle(*box)))
    except Exception as error:  # noqa: BLE001 - QgsCsException is not importable by name
        record.note(f"The layer bbox could not be transformed: {error}")


def _apply_style(layer: QgsMapLayer, entry: planning.Entry, record: LayerReport) -> None:
    """Convert the Style Object onto the layer, as far as QGIS reaches."""
    style = entry.layer.style
    if style is None:
        return
    if entry.layer.source.type in IMAGERY:
        record.note(
            f"The document gives a style for a {entry.layer.source.type} source, which the spec "
            "forbids; the style is ignored."
        )
        record.downgrade(PARTIAL)
        return
    try:
        merged = _style_layers(style)
    except FetchError as error:
        record.note(f"The style could not be read: {error}")
        record.downgrade(PARTIAL)
        return
    if isinstance(layer, QgsVectorTileLayer):
        notes = basemap_io.apply_style(layer, {"version": 8, "layers": merged})
        record.mapping += ", style via QgsMapBoxGlStyleConverter"
        for note in notes:
            record.note(f"Style converter: {note}")
        return
    if not isinstance(layer, QgsVectorLayer):
        return
    source_layers = tuple(str(name) for name in (entry.layer.source.get("source_layers") or []))
    applicable = styling.applicable(merged, source_layers, tiled=False)
    conversion = styling.convert(applicable, geometry_hint=_geometry_of(layer))
    if conversion.renderer is not None:
        layer.setRenderer(symbology.renderer_for(conversion.renderer))
    if conversion.label_field and conversion.label_field in layer_io.layer_fields(layer):
        layer.setLabeling(symbology.labeling_for(conversion.label_field))
        layer.setLabelsEnabled(True)
    if conversion.subset and not layer.setSubsetString(conversion.subset):
        record.note(f"QGIS rejected the converted filter {conversion.subset!r}.")
    for note in conversion.kept:
        record.note(f"Converted: {note}")
    for note in conversion.notes + conversion.dropped:
        record.note(note)
        record.downgrade(PARTIAL)


def _style_layers(style: Any) -> list[dict[str, Any]]:
    """Return the style layers of a Style Object, patched as the spec says."""
    reference: list[dict[str, Any]] = []
    if style.href:
        reference = style_layers(fetch_json(style.href))
    return styling.merge(reference, style.layers)


def _geometry_of(layer: QgsVectorLayer) -> str | None:
    from qgis.core import Qgis

    kind = layer.geometryType()
    if kind == Qgis.GeometryType.Point:
        return "point"
    if kind == Qgis.GeometryType.Line:
        return "line"
    if kind == Qgis.GeometryType.Polygon:
        return "fill"
    return None


def _apply_popup(layer: QgsMapLayer, entry: planning.Entry, record: LayerReport) -> None:
    """Turn a Popup Object into a QGIS map tip."""
    popup = entry.layer.popup
    if popup is None:
        return
    if not isinstance(layer, QgsVectorLayer):
        record.note("Popups apply to feature layers only; this one is imagery.")
        return
    rows = "".join(
        f"<tr><th align='left'>{name}</th><td>[% \"{name}\" %]</td></tr>"
        for name in popup.attributes
    )
    layer.setMapTipTemplate(f"<table>{rows}</table>")
    note = "Popup attributes became a QGIS map tip, which the user turns on in the View menu."
    if popup.trigger == "click":
        note += " QGIS shows a map tip on hover; click identification shows every attribute."
    record.note(note)


def _apply_groups(document: MapDocument, groups: dict[str, Any]) -> None:
    """Make each exclusive group mutually exclusive in the layer tree."""
    for group in document.groups:
        node = groups.get(group.id)
        if node is not None and group.exclusive:
            node.setIsMutuallyExclusive(True)


def _apply_view(
    document: MapDocument, built: planning.Plan, project: QgsProject, canvas: Any, report: Report
) -> None:
    """Point the canvas at the opening view and set the project's full extent."""
    box = built.extent_bbox
    if box is not None:
        project.viewSettings().setPresetFullExtent(_referenced(box, project))
    if document.extent is not None and (
        document.extent.minzoom is not None or document.extent.maxzoom is not None
    ):
        report.note(
            "QGIS has no navigation limit, so extent.minzoom and extent.maxzoom are recorded "
            "in this report only; the reader can zoom anywhere."
        )
    if canvas is None:
        return
    view = document.view
    if view is None:
        if box is not None:
            canvas.setExtent(_rectangle(box, project))
            canvas.refresh()
        return
    transform = QgsCoordinateTransform(wgs84(), project.crs(), project)
    centre = transform.transform(view.center[0], view.center[1])
    canvas.setCenter(centre)
    canvas.zoomScale(scale_for_zoom(view.zoom, view.center[1]))
    if view.bearing:
        canvas.setRotation(-view.bearing)
    if view.pitch:
        report.note(f"view.pitch of {view.pitch} has no 2D equivalent; the canvas stays flat.")
    canvas.refresh()


def _rectangle(box: tuple[float, float, float, float], project: QgsProject) -> QgsRectangle:
    transform = QgsCoordinateTransform(wgs84(), project.crs(), project)
    return transform.transformBoundingBox(QgsRectangle(*box))


def _referenced(box: tuple[float, float, float, float], project: QgsProject) -> Any:
    from qgis.core import QgsReferencedRectangle

    return QgsReferencedRectangle(_rectangle(box, project), project.crs())


def layer_of(project: QgsProject, layer_id: str) -> QgsMapLayer | None:
    """Return the project layer that came from the document layer ``layer_id``."""
    for layer in project.mapLayers().values():
        if layer.customProperty(LAYER_ID) == layer_id:
            return layer
    return None


def is_raster(layer: QgsMapLayer) -> bool:
    """Return whether the layer draws imagery."""
    return isinstance(layer, QgsRasterLayer)
