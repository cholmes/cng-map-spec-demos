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
from qgis_cng_map.core import portrayal
from qgis_cng_map.core import style as styling
from qgis_cng_map.core.document import DATA_TYPES, MapDocument, Source, bbox_2d
from qgis_cng_map.core.export import (
    carried_document_fields,
    carried_layer_fields,
    carried_view_fields,
    parent_url,
)
from qgis_cng_map.core.maplibre import style_layers
from qgis_cng_map.core.report import (
    APPROXIMATED,
    FAILED,
    HIDDEN,
    HIDDEN_BY_GROUP,
    SKIPPED,
    LayerReport,
    Report,
)
from qgis_cng_map.core.zoom import scale_for_zoom
from qgis_cng_map.qgis_io import basemap as basemap_io
from qgis_cng_map.qgis_io import discovery as discovery_io
from qgis_cng_map.qgis_io import layers as layer_io
from qgis_cng_map.qgis_io import symbology
from qgis_cng_map.qgis_io.crs import crs_of, wgs84
from qgis_cng_map.qgis_io.network import FetchError, fetch_json

# Custom properties that let the export write the layer back as it came in.
LAYER_ID = "cng_map/layer_id"
GROUP_ID = "cng_map/group_id"
SLOT = "cng_map/slot"
# The Layer Object fields QGIS holds no state for, as JSON, so the export
# writes the document's own values back rather than losing them.
LAYER_JSON = "cng_map/layer"
# The stylesheet the layer tracks, and the id of the style layer the QGIS
# symbology was read from, so the export writes the symbology as its patch.
STYLE_HREF = "cng_map/style_href"
STYLE_LAYER_ID = "cng_map/style_layer_id"
SOURCE_TYPE = "cng_map/source_type"
SOURCE_HREF = "cng_map/source_href"
# The whole Source Object as JSON, so the export writes back every
# type-specific field the plugin itself does not read.
SOURCE_JSON = "cng_map/source"
# Which delivery of the source QGIS drew: 0 is the canonical one.
DELIVERY = "cng_map/delivery"
BASEMAP = "cng_map/basemap"
# The project scope the plugin keeps map-level fields under.
ENTRY_SCOPE = "cng_map"


def open_document(
    document: MapDocument,
    project: QgsProject | None = None,
    canvas: Any = None,
    *,
    add_fallback_basemap: bool = True,
    service: Any = None,
) -> Report:
    """Build the project state of ``document``, and report what each layer became.

    ``service`` looks deliveries up out of band; pass False to switch the
    lookup off, or a ``TileService`` of your own to point it elsewhere.
    """
    target = project if project is not None else QgsProject.instance()
    report = Report(title=document.title)
    built = planning.build(document)
    _discover(built, report, service)
    report.notes.extend(built.notes)
    target.setTitle(document.title)
    if document.description:
        metadata = target.metadata()
        metadata.setAbstract(document.description)
        target.setMetadata(metadata)
    # Nothing renders a thumbnail. It rides along only so the export can say
    # the fork is not carrying the parent's picture; it is never written back.
    target.writeEntry(ENTRY_SCOPE, "thumbnail", document.thumbnail or "")
    # Document fields QGIS has no state for ride along the same way.
    target.writeEntry(ENTRY_SCOPE, "document", json.dumps(_kept_fields(document)))
    _apply_projection(document, target, report)
    root = target.layerTreeRoot()
    groups: dict[str, Any] = {}
    for entry in built.entries:
        _open_entry(entry, built, target, root, groups, report, fallback=add_fallback_basemap)
    _apply_groups(document, groups)
    _apply_view(document, built, target, canvas, report)
    return report


def _kept_fields(document: MapDocument) -> dict[str, Any]:
    """Return the document fields the export writes back unchanged.

    QGIS has state for a title, a CRS and a canvas, and for nothing else the
    Map Object carries. Everything else rides along here so the export can
    write it back and say that QGIS showed none of it.
    """
    kept: dict[str, Any] = {}
    if document.projection_info is not None:
        kept["projection"] = document.projection_info
    elif document.projection != "EPSG:3857":
        kept["projection"] = document.projection
    if document.style_spec is not None:
        kept["style_spec"] = document.style_spec
    if document.interaction is not None:
        kept["interaction"] = document.interaction
    if document.extent is not None and document.extent.zoom_range is not None:
        kept["zoom_range"] = list(document.extent.zoom_range)
    kept["carried"] = carried_document_fields(document)
    kept["view"] = carried_view_fields(document)
    parent = parent_url(document)
    if parent is not None:
        # The URL the document was opened from, so an export can record it as
        # the parent in a derived_from link, per the spec's fork rule.
        kept["source_url"] = parent
        kept["source_title"] = document.title
    return kept


def _discover(built: planning.Plan, report: Report, service: Any) -> None:
    """Look a better delivery up for each layer QGIS would draw badly.

    The lookup runs only for the layers that need one, so a document whose
    every delivery is native makes no request at all.
    """
    if service is False:
        return
    wanted = [
        entry
        for entry in built.entries
        if planning.quality(entry.drawn)[0] != planning.NATIVE
        and discovery_io.looks_up(entry.layer.source)
    ]
    if not wanted:
        return
    lookup = service if service is not None else discovery_io.TileService()
    used = 0
    for entry in wanted:
        found = lookup.find(entry.layer.source)
        if found is None:
            continue
        if planning.with_discovery(entry, _with_limits(found, lookup), found.label):
            used += 1
    if used:
        report.note(
            f"{used} layer(s) draw a delivery found in the {lookup.service} index rather than "
            "the delivery the document names. Exporting this project writes those deliveries "
            "into the layer's alternates."
        )


def _with_limits(found: Any, lookup: Any) -> Any:
    """Return the discovered source with the tileset's own zoom range, where it has one."""
    source = found.source
    if source.type != "xyz" or source.get("format") != "mvt":
        return source
    limits = getattr(lookup, "limits", discovery_io.tile_limits)
    minzoom, maxzoom = limits(found.service, found.identifier)
    if minzoom is None and maxzoom is None:
        return source
    extra = dict(source.extra)
    if minzoom is not None:
        extra["min_tile_zoom"] = minzoom
    if maxzoom is not None:
        extra["max_tile_zoom"] = maxzoom
    return Source(type=source.type, href=source.href, extra=extra)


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
            mapping=planning.SUPPORT.get(entry.drawn.type, "unsupported"),
        )
    )
    for note in entry.notes:
        record.note(note)
    degraded_slot = (
        not entry.basemap and layer.slot != "above-labels" and built.document.basemap is not None
    )
    if layer.highlight or degraded_slot:
        # The spec: a client that cannot indicate the hovered feature, or
        # cannot honour the slot, MUST report the layer approximated. The plan
        # carries both notes.
        record.downgrade(APPROXIMATED)
    if not entry.supported:
        record.downgrade(SKIPPED)
        return
    drawn = entry.drawn
    try:
        if drawn.type == "maplibre-style":
            result = basemap_io.build(drawn, layer.label, basemap=entry.basemap)
        else:
            result = layer_io.build(drawn, layer.label)
    except layer_io.LayerSkippedError as unavailable:
        # A fact about this client, not about a server: skipped, not failed.
        record.note(str(unavailable))
        record.downgrade(SKIPPED)
        return
    except layer_io.LayerError as error:
        record.note(str(error))
        if entry.basemap and fallback:
            try:
                result = basemap_io.fallback()
            except layer_io.LayerError as failure:
                record.note(str(failure))
                record.downgrade(FAILED)
                return
            record.downgrade(APPROXIMATED)
        else:
            record.downgrade(FAILED)
            return
    record.mapping = result.mapping
    for note in result.notes:
        record.note(note)
    if result.notes:
        record.downgrade(APPROXIMATED)
    if entry.hidden_by is not None:
        record.downgrade(HIDDEN_BY_GROUP)
    elif not entry.visible:
        record.downgrade(HIDDEN)
    for built_layer in result.layers:
        _finish_layer(built_layer, entry, built, record)
        project.addMapLayer(built_layer, False)
        node = _parent(entry, built.document, root, groups).insertLayer(0, built_layer)
        node.setItemVisibilityChecked(entry.visible)


def _parent(entry: planning.Entry, document: MapDocument, root: Any, groups: dict[str, Any]) -> Any:
    """Return the tree node a layer belongs under, creating its group if needed."""
    if entry.group is None:
        return root
    return _group_node(entry.group, document, root, groups, set())


def _group_node(
    group: Any, document: MapDocument, root: Any, groups: dict[str, Any], seen: set[str]
) -> Any:
    """Return (creating as needed) a group's tree node, under its parent's.

    Groups nest through ``parent``; a cycle or a parent that matches no Group
    Object leaves the group at the top level.
    """
    node = groups.get(group.id)
    if node is not None:
        return node
    seen.add(group.id)
    above = root
    if group.parent is not None and group.parent not in seen:
        found = next((item for item in document.groups if item.id == group.parent), None)
        if found is not None:
            above = _group_node(found, document, root, groups, seen)
    node = above.insertGroup(0, group.title or group.id)
    # The document's own group id, so the export writes it back rather than
    # deriving a new one from the title the switcher shows.
    node.setCustomProperty(GROUP_ID, group.id)
    groups[group.id] = node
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
    written = source.as_dict()
    if entry.discovered is not None:
        # The spec asks an editor to save what it discovered, so the next
        # client skips the lookup.
        written["alternates"] = [
            *written.get("alternates", []),
            entry.discovered.as_dict(),
        ]
    layer.setCustomProperty(SOURCE_JSON, json.dumps(written))
    layer.setCustomProperty(DELIVERY, entry.delivery_kind)
    layer.setCustomProperty(LAYER_JSON, json.dumps(carried_layer_fields(entry.layer)))
    if entry.layer.style is not None and entry.layer.style.href:
        layer.setCustomProperty(STYLE_HREF, entry.layer.style.href)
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
        _apply_default_portrayal(layer, entry, record)
        return
    if isinstance(layer, QgsRasterLayer):
        record.note(
            f"The document gives a style for a {entry.layer.source.type} source that QGIS draws "
            "as imagery, which the spec forbids; the style is ignored."
        )
        record.downgrade(APPROXIMATED)
        return
    try:
        merged = _style_layers(style)
    except FetchError as error:
        record.note(f"The style could not be read: {error}")
        record.downgrade(APPROXIMATED)
        return
    tiled = isinstance(layer, QgsVectorTileLayer)
    # The spec reads data_type and source_layers from the delivery the client
    # actually renders, and source_layers is authoritative: binding is
    # restricted to it without fetching anything.
    source_layers = tuple(str(name) for name in (entry.drawn.get("source_layers") or []))
    bound = styling.applicable(merged, source_layers, tiled=tiled)
    if tiled and source_layers and len(bound) < len(merged):
        record.note(
            f"The source names its source layers ({', '.join(source_layers)}), which the spec "
            f"makes authoritative, so {len(merged) - len(bound)} of the stylesheet's "
            f"{len(merged)} style layers are not bound."
        )
    if tiled:
        notes = basemap_io.apply_style(layer, {"version": 8, "layers": bound})
        record.mapping += ", style via QgsMapBoxGlStyleConverter"
        for note in notes:
            record.note(f"Style converter: {note}")
        return
    if not isinstance(layer, QgsVectorLayer):
        return
    conversion = styling.convert(bound, geometry_hint=_geometry_of(layer))
    if conversion.chosen_id is not None:
        layer.setCustomProperty(STYLE_LAYER_ID, conversion.chosen_id)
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
        record.downgrade(APPROXIMATED)


def _apply_default_portrayal(
    layer: QgsMapLayer, entry: planning.Entry, record: LayerReport
) -> None:
    """Draw a style-less layer as the spec's normative default portrayal.

    It applies to a **feature** source. For a tiled vector source with no
    style and no ``source_layers`` the document never names the layers inside
    the archive, so there is nothing to key a default on; the spec says to
    report that rather than invent one.
    """
    drawn = entry.drawn
    source_layers = tuple(str(name) for name in (drawn.get("source_layers") or []))
    if isinstance(layer, QgsVectorTileLayer):
        if not source_layers:
            record.note(
                "The document gives no style and the source names no source layers, so nothing "
                "says what is inside the archive and no default portrayal can be keyed to it. "
                "QGIS draws its own symbology, which is not the document's."
            )
            record.downgrade(APPROXIMATED)
        return
    if not isinstance(layer, QgsVectorLayer):
        return
    if drawn.type not in DATA_TYPES and drawn.type not in {"local", "pmtiles"}:
        return
    geometry = _geometry_of(layer)
    conversion = styling.convert(portrayal.for_geometry(geometry), geometry_hint=geometry)
    if conversion.renderer is None:
        return
    layer.setRenderer(symbology.renderer_for(conversion.renderer))
    record.note(portrayal.NOTE)
    for note in conversion.dropped:
        record.note(note)
        record.downgrade(APPROXIMATED)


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
    """Turn the tooltip (or, without one, the popup) into a QGIS map tip.

    A QGIS map tip shows on hover, so it is the natural vehicle for
    ``tooltip``; a ``popup`` (click) is approximated by the same map tip
    when it is the only one, with Identify as the click path.
    """
    tooltip = entry.layer.tooltip
    popup = entry.layer.popup
    shown = tooltip if tooltip is not None else popup
    if shown is None:
        return
    if not isinstance(layer, QgsVectorLayer):
        record.note("Popups and tooltips apply to feature layers only; this one is imagery.")
        return
    rows = "".join(
        f"<tr><th align='left'>{name}</th><td>[% \"{name}\" %]</td></tr>"
        for name in shown.attributes
    )
    layer.setMapTipTemplate(f"<table>{rows}</table>")
    if tooltip is not None:
        note = "Tooltip attributes became a QGIS map tip, which the user turns on in the View menu."
        if popup is not None:
            note += (
                " The popup (click) attributes are approximated: QGIS Identify shows every "
                "attribute, not the document's selection."
            )
    else:
        note = (
            "Popup attributes became a QGIS map tip, which the user turns on in the View menu. "
            "QGIS shows a map tip on hover; click identification shows every attribute."
        )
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
            "QGIS has no navigation limit, so extent.zoom_range is recorded in this report "
            "only; the reader can zoom anywhere."
        )
    if canvas is None:
        return
    view = document.view
    if view is None:
        if box is not None:
            canvas.setExtent(_rectangle(box, project))
            canvas.refresh()
        return
    # bbox is the viewport-independent spelling and wins when both forms are
    # present: a document carrying both was re-saved, and the box is the
    # authored intent.
    opening = bbox_2d(view.bbox)
    if opening is not None:
        canvas.setExtent(_rectangle(opening, project))
        if view.centred:
            report.note(
                "The opening view gives both a bbox and a centre with a zoom. The spec makes "
                "the bbox win, so the canvas is fitted to the box."
            )
    elif view.center is not None and view.zoom is not None:
        transform = QgsCoordinateTransform(wgs84(), project.crs(), project)
        canvas.setCenter(transform.transform(view.center[0], view.center[1]))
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
