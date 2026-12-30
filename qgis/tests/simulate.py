"""Stand in for QGIS: turn a plan into the draft the reader would produce.

The real path is document -> plan -> QGIS project -> draft -> document.
``scripts/smoke_qgis.py`` runs that path. This module runs the same arithmetic
without QGIS, so the round trip is covered by the stdlib test suite too.
"""

from __future__ import annotations

from qgis_cng_map.core import style as styling
from qgis_cng_map.core.document import MapDocument
from qgis_cng_map.core.export import GroupDraft, LayerDraft, ProjectDraft, SourceDraft
from qgis_cng_map.core.plan import Entry, Plan, build
from qgis_cng_map.core.zoom import scale_for_zoom

# Source types this plugin opens as a layer and can write back unchanged.
ROUND_TRIPS = (
    "xyz",
    "wms",
    "wmts",
    "cog",
    "geojson",
    "flatgeobuf",
    "geoparquet",
    "pmtiles",
    "local",
)


def draft_of(document: MapDocument) -> ProjectDraft:
    """Return the draft a QGIS project built from ``document`` would read back as."""
    plan: Plan = build(document)
    draft = ProjectDraft(
        title=document.title,
        groups=[
            GroupDraft(
                id=group.id,
                title=group.title or group.id,
                exclusive=group.exclusive,
                parent=group.parent,
            )
            for group in document.groups
        ],
        bbox=plan.extent_bbox,
        thumbnail=document.thumbnail,
        projection=(
            document.projection_info
            if document.projection_info is not None
            else (document.projection if document.projection != "EPSG:3857" else None)
        ),
        style_spec=document.style_spec,
        interaction=document.interaction,
        zoom_range=document.extent.zoom_range if document.extent is not None else None,
    )
    if document.view is not None:
        draft.center = document.view.center
        draft.scale = scale_for_zoom(document.view.zoom, document.view.center[1])
    for entry in plan.entries:
        if not entry.supported:
            continue
        draft.layers.append(_layer(entry))
    return draft


def _layer(entry: Entry) -> LayerDraft:
    layer = entry.layer
    canonical = layer.source
    extra = dict(canonical.extra)
    if canonical.alternates:
        extra["alternates"] = [item.as_dict() for item in canonical.alternates]
    source = (
        SourceDraft(type=canonical.type, href=canonical.href, extra=extra)
        if entry.drawn.type in ROUND_TRIPS
        else None
    )
    renderer = None
    if layer.style is not None and layer.style.layers:
        renderer = styling.convert(list(layer.style.layers)).renderer
    return LayerDraft(
        id=layer.id,
        title=layer.label,
        source=source,
        visible=entry.visible,
        opacity=layer.opacity,
        min_scale=entry.min_scale,
        max_scale=entry.max_scale,
        group=entry.group.id if entry.group else None,
        renderer=renderer,
        bbox=entry.bbox,
        attribution=layer.attribution,
        basemap=entry.basemap,
    )
