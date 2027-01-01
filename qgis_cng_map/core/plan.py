"""Turn a map document into the order, visibility and scales QGIS needs.

Everything here is arithmetic on the document: the layer order, the
exclusive-group rule, and the zoom-to-scale conversion. ``qgis_io.project``
executes the plan.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from qgis_cng_map.core import extensions
from qgis_cng_map.core.credentials import warning as credential_warning
from qgis_cng_map.core.document import SPEC_VERSION, Group, Layer, MapDocument, Source, bbox_2d
from qgis_cng_map.core.hrefs import local_path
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
    "local": "a file beside the document, read by GDAL or OGR",
}

# Hosts whose tile services this client prefers outright. A tilejson or xyz
# delivery served from one of these hosts, or from a subdomain of one, is
# drawn ahead of every other delivery QGIS can read, the canonical source
# included. This is a client preference, not a spec rule.
FAST_TILE_HOSTS = ("portolan-sdi.org",)
FAST_TILE_TYPES = ("tilejson", "xyz")

# Purposes an alternate may declare. A client SHOULD NOT prefer a
# lower-fidelity or rendered delivery over a readable one unless its
# capabilities force it, which is what DEMOTED_PURPOSES implements.
DEMOTED_PURPOSES = ("lower-fidelity", "rendered")

# How well QGIS serves one delivery. The spec lets a client pick a later
# supported alternate that serves it better, which is what DEGRADED is for.
NATIVE = 0
DEGRADED = 1
UNSUPPORTED = 2
# Where the delivery QGIS drew came from.
_DEGRADED_NOTE = "The canonical delivery is degraded in QGIS: "
CANONICAL = "canonical"
ALTERNATE = "alternate"
DISCOVERED = "discovered"


def quality(source: Source) -> tuple[int, str]:
    """Return how well QGIS can draw one delivery, and why.

    A vector PMTiles archive is degraded, not unsupported: QGIS has no
    PMTiles vector tile provider, so GDAL hands back plain features at one
    zoom. An XYZ delivery of the same tiles draws natively.
    """
    if source.type not in SUPPORT:
        return UNSUPPORTED, f"QGIS has no reader for a {source.type!r} source"
    if source.type == "local":
        name = str(source.get("name") or "the local file")
        if source.href and Path(local_path(source.href)).exists():
            return NATIVE, f"local file {name!r}, resolved against the document's directory"
        return DEGRADED, f"the local file {name!r} is not on this machine"
    if source.type == "pmtiles" and str(source.get("data_type") or "") != "raster":
        return DEGRADED, (
            "QGIS has no PMTiles vector tile provider, so GDAL reads the archive as plain "
            "features at one zoom"
        )
    if source.type == "xyz" and source.get("scheme") == "tms":
        return DEGRADED, "QGIS reads XYZ only, so TMS tiles come out flipped"
    return NATIVE, SUPPORT[source.type]


def demoted(source: Source) -> bool:
    """Return whether a delivery declares a purpose a client should avoid."""
    return str(source.get("purpose") or "") in DEMOTED_PURPOSES


def fast_tiles(source: Source) -> bool:
    """Return whether a delivery is a tile service on a preferred fast host."""
    if source.type not in FAST_TILE_TYPES or not source.href:
        return False
    host = urlsplit(source.href).hostname or ""
    return any(host == fast or host.endswith("." + fast) for fast in FAST_TILE_HOSTS)


def choose(source: Source) -> tuple[Source, int, int, str]:
    """Return the delivery to draw, its index, its quality, and why.

    Index 0 is the canonical source. A tilejson or xyz delivery served from
    a host in FAST_TILE_HOSTS wins first, if QGIS can read it at all: the
    first such delivery in the author's order. Otherwise the walk takes the
    first delivery QGIS draws natively; with none, the first it can draw at
    all; with none of those, the canonical source, which the caller then
    skips. Within each
    quality rank an entry whose ``purpose`` is ``lower-fidelity`` or
    ``rendered`` yields to one without — the spec's "SHOULD NOT prefer them
    over a readable delivery unless capabilities force it". A demoted entry
    QGIS draws natively still beats a non-demoted one it draws degraded:
    that is the capability-forced case.
    """
    graded = [(index, item, *quality(item)) for index, item in enumerate(source.deliveries)]
    for index, item, rank, reason in graded:
        if rank != UNSUPPORTED and fast_tiles(item):
            host = urlsplit(item.href or "").hostname
            return item, index, rank, f"{reason}; tiles from {host} load fastest"
    for wanted in (NATIVE, DEGRADED):
        for avoid_demoted in (True, False):
            for index, item, rank, reason in graded:
                if rank == wanted and (not demoted(item) if avoid_demoted else True):
                    return item, index, rank, reason
    return source, 0, UNSUPPORTED, graded[0][3]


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
    # The delivery QGIS draws: the canonical source, one of its alternates, or
    # one found in a tile service index.
    source: Source | None = None
    delivery: int = 0
    delivery_kind: str = CANONICAL
    discovered: Source | None = None
    # The id of the exclusive-group member that took the slot, when one did.
    hidden_by: str | None = None
    notes: list[str] = field(default_factory=list)

    @property
    def bbox(self) -> tuple[float, float, float, float] | None:
        """Return the layer's own extent in WGS 84."""
        return bbox_2d(self.layer.bbox)

    @property
    def drawn(self) -> Source:
        """Return the source QGIS reads, which may be an alternate."""
        return self.source if self.source is not None else self.layer.source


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
    if document.view is not None and document.view.bbox is not None:
        box = bbox_2d(document.view.bbox)
        if box is not None:
            return (box[1] + box[3]) / 2.0
    if document.view is not None and document.view.center is not None:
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
    plan.notes.extend(_version_notes(document))
    for uri in extensions.unknown(document.extensions):
        plan.notes.append(
            f"The document declares the extension {uri}, which this plugin does not "
            "implement; its fields are ignored."
        )
    cycles = group_cycles(document)
    if cycles:
        plan.notes.append(
            f"The groups {', '.join(repr(name) for name in cycles)} are reachable from "
            "themselves through parent, which makes the document invalid. The plugin does not "
            "follow the cycle: those groups are treated as top-level."
        )
    if document.legend is not None:
        plan.notes.append(
            "The document carries a map-level legend. QGIS renders no authored legend, so its "
            "entries are not drawn; the legend rides along to the export unchanged."
        )
    if document.projection != "EPSG:3857":
        plan.notes.append(
            f"The document asks for {document.projection}. QGIS uses it as the project CRS, "
            "but every zoom stays a WebMercatorQuad zoom, so the scale limits are unchanged."
        )
    if document.interaction is not None and any(
        value is False for value in document.interaction.values()
    ):
        off = ", ".join(
            sorted(key for key, value in document.interaction.items() if value is False)
        )
        plan.notes.append(
            f"The document switches interaction off ({off}). QGIS is not an embedded viewer "
            "and has no per-project gesture switches, so interaction is approximated: the "
            "fields are kept for export only."
        )
    if document.basemap is not None:
        plan.entries.append(_entry(document.basemap, document, latitude, basemap=True))
    taken = _exclusive_visibility(document)
    for layer in document.layers:
        entry = _entry(layer, document, latitude)
        entry.hidden_by = taken.get(layer.id)
        entry.visible = layer.visible and entry.hidden_by is None
        if entry.hidden_by is not None:
            entry.notes.append(
                f"The exclusive group {layer.group!r} gave the slot to {entry.hidden_by!r}, the "
                "last visible member in layers order, so this layer opens hidden."
            )
        if document.basemap is not None and layer.slot != "above-labels":
            # The spec's degraded placement: QGIS has one layer object per
            # source and no notion of a style layer to splice between, so an
            # overlay can only go above the whole basemap, labels included.
            entry.notes.append(
                "The layer asks for the below-labels slot, which QGIS cannot honour: it has no "
                "basemap label boundary to insert before, so the overlay draws above the whole "
                "basemap, labels included."
            )
        plan.entries.append(entry)
    return plan


def _version_notes(document: MapDocument) -> list[str]:
    """Return what to say about the document's ``map_version``.

    Documents of the same major version are compatible, and during ``0.x``
    the minor version plays the major-version role. A different major is a
    document this plugin cannot promise to read; a different minor is read
    with the unknown-fields rule and said so.
    """
    ours = _version(SPEC_VERSION) or (0, 1, 0)
    theirs = _version(document.map_version)
    if theirs is None:
        return [
            f"The document states map_version {document.map_version!r}, which is not a version "
            f"number. It is read as though it were {SPEC_VERSION}."
        ]
    if theirs[0] != ours[0] or (ours[0] == 0 and theirs[1] != ours[1]):
        return [
            f"The document states map_version {document.map_version!r}; this plugin implements "
            f"{SPEC_VERSION}. Only documents of the same major version are compatible — during "
            "0.x the minor version plays that role — so the whole map may be misread."
        ]
    if theirs[2:] != ours[2:]:
        return [
            f"The document states map_version {document.map_version!r} against this plugin's "
            f"{SPEC_VERSION}. Same major version, so it is read with the unknown-fields rule: "
            "any field this plugin does not know is ignored rather than refused."
        ]
    return []


def _version(text: str) -> tuple[int, ...] | None:
    parts = text.split(".")
    if not all(part.isdigit() for part in parts) or not parts:
        return None
    return tuple(int(part) for part in parts)


def group_cycles(document: MapDocument) -> list[str]:
    """Return the ids of the groups reachable from themselves through ``parent``."""
    parents = {group.id: group.parent for group in document.groups}
    found: list[str] = []
    for start in parents:
        seen = {start}
        name = parents.get(start)
        while name is not None and name in parents:
            if name in seen:
                found.append(start)
                break
            seen.add(name)
            name = parents.get(name)
    return found


def _entry(layer: Layer, document: MapDocument, latitude: float, *, basemap: bool = False) -> Entry:
    group = document.group_of(layer) if not basemap else None
    minzoom = None if basemap else layer.minzoom
    maxzoom = None if basemap else layer.maxzoom
    out, into = scale_range(minzoom, maxzoom, latitude)
    drawn, index, rank, reason = choose(layer.source)
    entry = Entry(
        layer=layer,
        basemap=basemap,
        visible=layer.visible,
        group=group,
        min_scale=out,
        max_scale=into,
        supported=rank != UNSUPPORTED,
        source=drawn,
        delivery=index,
        delivery_kind=ALTERNATE if index else CANONICAL,
    )
    if not entry.supported:
        skipped = f"Source type {layer.source.type!r} is not one this plugin reads"
        if layer.source.alternates:
            others = ", ".join(item.type for item in layer.source.alternates)
            skipped += f", and neither is any of its alternates ({others})"
        entry.notes.append(f"{skipped}; the layer is skipped.")
    elif index > 0:
        entry.notes.append(
            f"Drew alternate delivery {index} ({drawn.type}: {drawn.href}) rather than the "
            f"canonical {layer.source.type} source, because {reason}. The document still names "
            "the canonical source."
        )
    elif rank == DEGRADED:
        entry.notes.append(
            f"{_DEGRADED_NOTE}{reason}. No alternate delivery in the document reads better."
        )
    if rank != UNSUPPORTED and demoted(drawn):
        entry.notes.append(
            f"The drawn delivery declares purpose {drawn.get('purpose')!r}, so the layer is "
            "approximated: no delivery QGIS reads better was available."
        )
    auth = drawn.get("auth") if entry.supported else None
    if isinstance(auth, dict) and auth.get("scheme") not in (None, "none"):
        named = f" ({auth.get('name')})" if auth.get("name") else ""
        entry.notes.append(
            f"The source declares it needs credentials: scheme {auth.get('scheme')!r}{named}. "
            "The document carries no secret; supply the credential in QGIS if the request fails."
        )
    if layer.highlight:
        entry.notes.append(
            "The layer asks for hover highlight, which QGIS has no per-layer concept for; "
            "the layer is approximated."
        )
    for delivery in layer.source.deliveries:
        leak = credential_warning(delivery.href)
        if leak is not None:
            entry.notes.append(leak)
    if layer.legend is not None:
        entry.notes.append(
            "The layer carries an authored legend. QGIS builds its legend from the symbology it "
            "drew and renders no authored one, so the entries are not shown; the legend rides "
            "along to the export unchanged."
        )
        if _legend_has_values(layer.legend):
            entry.notes.append(
                "The legend carries entry values, which this plugin does not wire to anything; "
                "they are ignored."
            )
    if layer.group is not None and group is None:
        entry.notes.append(
            f"Group {layer.group!r} matches no Group Object, so the layer is ungrouped."
        )
    if basemap and (layer.minzoom is not None or layer.maxzoom is not None):
        entry.notes.append("minzoom and maxzoom are ignored on the basemap, per the spec.")
    return entry


def _legend_has_values(legend: dict) -> bool:
    entries = legend.get("entries")
    if not isinstance(entries, list):
        return False
    return any(isinstance(item, dict) and "values" in item for item in entries)


def _exclusive_visibility(document: MapDocument) -> dict[str, str]:
    """Return, per layer an exclusive group hides, the member that took the slot.

    In an exclusive group the last visible member in ``layers`` order wins.
    """
    taken: dict[str, str] = {}
    for group in document.groups:
        if not group.exclusive:
            continue
        members = [layer for layer in document.layers if layer.group == group.id]
        shown = [layer for layer in members if layer.visible]
        for layer in shown[:-1]:
            taken[layer.id] = shown[-1].id
    return taken


def with_discovery(entry: Entry, source: Source, label: str) -> bool:
    """Use a discovered delivery when it reads better than the chosen one.

    Discovered deliveries rank after the document's own, so this only
    replaces a delivery QGIS draws worse. Returns whether it was used.
    """
    rank, _ = quality(source)
    chosen, _reason = quality(entry.drawn)
    if rank >= chosen or rank == UNSUPPORTED:
        return False
    entry.source = source
    entry.discovered = source
    entry.delivery_kind = DISCOVERED
    entry.supported = True
    # The note about the delivery that was about to be drawn is now stale.
    entry.notes = [note for note in entry.notes if not note.startswith(_DEGRADED_NOTE)]
    entry.notes.append(
        f"Drew a delivery discovered out of band ({label}: {source.href}), which QGIS draws "
        f"natively, because the document's own best delivery is worse here: {_reason}. The "
        "document still names the canonical source, and an export writes the discovered "
        "delivery into alternates."
    )
    return True
