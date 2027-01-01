"""Which official extensions a document uses, and which ones this plugin knows."""

from __future__ import annotations

from typing import Any

# Official extensions live in the spec repository and are identified by the
# URL of their JSON Schema.
_BASE = "https://cholmes.github.io/cng-map-spec/extensions/"


def identifier(name: str) -> str:
    """Return the schema URI that identifies one official extension."""
    return f"{_BASE}{name}/schema.json"


# The official extensions this plugin reads the fields of. Each is at least
# carried through a round trip with a report note; none is silently dropped:
# styles      — converted to QGIS symbology via the GL converter (partial)
# legends     — carried and reported; QGIS renders no authored legend
# popups      — tooltip/popup approximated by a QGIS map tip; highlight reported
# groups      — layer tree groups, exclusive visibility included
# projections — display projection set as the project CRS; source crs read
# provenance  — carried and reported; derived_from links written on export
# alternates  — delivery choice and failover, purpose demotion included
# ogc-services— wms and wmts layers
# controls    — interaction reported and carried for export
SUPPORTED = frozenset(
    identifier(name)
    for name in (
        "styles",
        "legends",
        "popups",
        "groups",
        "projections",
        "provenance",
        "alternates",
        "ogc-services",
        "controls",
    )
)


def unknown(declared: tuple[str, ...] | list[str]) -> list[str]:
    """Return the declared extension identifiers this plugin does not implement."""
    return [uri for uri in declared if uri not in SUPPORTED]


def used(document: dict[str, Any]) -> list[str]:
    """Return the official extensions an exported document uses, by identifier.

    The spec: exporters MUST list every extension the document uses. Detection
    goes by the fields each official extension owns, so it needs no state
    beyond the finished document itself.
    """
    layers = [item for item in document.get("layers") or [] if isinstance(item, dict)]
    basemap = document.get("basemap")
    if isinstance(basemap, dict):
        layers.append(basemap)
    sources: list[dict[str, Any]] = []
    for layer in layers:
        source = layer.get("source")
        if isinstance(source, dict):
            sources.append(source)
            sources.extend(item for item in source.get("alternates") or [] if isinstance(item, dict))
    links = [item for item in document.get("links") or [] if isinstance(item, dict)]
    found = {
        "styles": "style_spec" in document or any("style" in layer for layer in layers),
        "legends": "legend" in document or any("legend" in layer for layer in layers),
        "popups": any(
            name in layer for layer in layers for name in ("popup", "tooltip", "highlight")
        ),
        "groups": bool(document.get("groups")) or any("group" in layer for layer in layers),
        "projections": "projection" in document or any("crs" in source for source in sources),
        "provenance": any("provenance" in layer for layer in layers)
        or any(link.get("rel") in ("derived_from", "uses") for link in links),
        "alternates": any(
            "alternates" in source or "purpose" in source for source in sources
        ),
        "ogc-services": any(source.get("type") in ("wms", "wmts") for source in sources),
        "controls": "interaction" in document,
    }
    return [identifier(name) for name, present in found.items() if present]


def merged(existing: list[Any] | None, detected: list[str]) -> list[str]:
    """Return the declaration to write: the document's own entries, then the detected."""
    kept = [str(uri) for uri in existing or []]
    return kept + [uri for uri in detected if uri not in kept]
