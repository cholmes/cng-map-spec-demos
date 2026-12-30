"""Find other deliveries of a source in a tile service's href index.

The spec lets a client discover deliveries out of band and treat them as if
the document had listed them. ``tiles.portolan-sdi.org`` serves exactly that
join: ``/lookup/{prefix}.json`` maps a publisher's own archive URL to the
tileset and raster IDs it serves, where ``prefix`` is the first two hex
characters of the SHA-256 of the URL as written. One shard is a few
kilobytes, so a lookup costs one small request.

Nothing here touches the network: ``qgis_io.discovery`` fetches the shard and
hands the JSON to these functions.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from urllib.parse import urlsplit, urlunsplit

from qgis_cng_map.core.document import Source

SERVICE = "https://tiles.portolan-sdi.org"
# Source types whose data this service may also serve as tiles.
LOOKUP_TYPES = ("pmtiles", "geoparquet", "flatgeobuf", "cog", "tilejson")
# The Source Cooperative gateway, which publishes the same objects as S3.
SOURCE_COOP_HOST = "data.source.coop"


@dataclass(frozen=True)
class Discovered:
    """A delivery found in a service index rather than in the document."""

    source: Source
    service: str
    identifier: str

    @property
    def label(self) -> str:
        """Return a phrase naming where this delivery came from."""
        return f"{self.identifier} on {urlsplit(self.service).netloc or self.service}"


def shard_name(href: str) -> str:
    """Return the lookup shard that would hold ``href``."""
    return hashlib.sha256(href.encode("utf-8")).hexdigest()[:2]


def shard_url(href: str, service: str = SERVICE) -> str:
    """Return the URL of the lookup shard that would hold ``href``."""
    return f"{service.rstrip('/')}/lookup/{shard_name(href)}.json"


def candidate_hrefs(href: str) -> list[str]:
    """Return the spellings of ``href`` to look up, most likely first.

    The index is keyed on the URL as the publisher wrote it, so a lookup
    tries the href as given, then without a query or fragment, then the other
    spelling of a Source Cooperative object.
    """
    found: list[str] = []
    for candidate in (href, _bare(href), *_source_coop(href)):
        if candidate and candidate not in found:
            found.append(candidate)
    return found


def _bare(href: str) -> str:
    parts = urlsplit(href)
    if not parts.query and not parts.fragment:
        return ""
    return urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))


def _source_coop(href: str) -> list[str]:
    """Return the other spelling of a Source Cooperative object, if any."""
    parts = urlsplit(_bare(href) or href)
    if parts.scheme == "s3":
        return [f"https://{SOURCE_COOP_HOST}/{parts.netloc}{parts.path}"]
    if parts.netloc == SOURCE_COOP_HOST:
        path = parts.path.lstrip("/")
        bucket, _, key = path.partition("/")
        return [f"s3://{bucket}/{key}"] if key else []
    return []


def vector_deliveries(identifiers: list[str], service: str = SERVICE) -> list[Discovered]:
    """Return an XYZ delivery per vector tileset id the index named.

    The plain ``{z}/{x}/{y}.mvt`` route is the one to keep in a document; the
    service's TileJSON carries a versioned route meant to be refetched.
    """
    return [
        Discovered(
            source=Source(
                type="xyz",
                href=f"{service.rstrip('/')}/vector/{identifier}/{{z}}/{{x}}/{{y}}.mvt",
                extra={"format": "mvt"},
            ),
            service=service,
            identifier=identifier,
        )
        for identifier in identifiers
        if isinstance(identifier, str) and identifier
    ]


def raster_deliveries(records: list[object], service: str = SERVICE) -> list[Discovered]:
    """Return an XYZ delivery per raster record the index named, one preset each.

    A preset is the only way this service chooses raster rendering, so the
    first one stands in for the source's own render parameters. The caller
    reports that the portrayal may differ.
    """
    found: list[Discovered] = []
    for record in records:
        if not isinstance(record, dict):
            continue
        identifier = record.get("id")
        presets = record.get("presets")
        preset = presets[0] if isinstance(presets, list) and presets else None
        if not isinstance(identifier, str) or not isinstance(preset, str):
            continue
        found.append(
            Discovered(
                source=Source(
                    type="xyz",
                    href=f"{service.rstrip('/')}/raster/{identifier}/{preset}/{{z}}/{{x}}/{{y}}.png",
                    extra={"format": "png"},
                ),
                service=service,
                identifier=f"{identifier} ({preset})",
            )
        )
    return found


def deliveries(href: str, shard: dict[str, object], service: str = SERVICE) -> list[Discovered]:
    """Return the deliveries a lookup shard holds for ``href``, vectors first."""
    found: list[Discovered] = []
    for candidate in candidate_hrefs(href):
        vectors = _entry(shard, "by_href", candidate)
        if isinstance(vectors, list):
            found.extend(vector_deliveries(list(vectors), service))
        rasters = _entry(shard, "by_raster_href", candidate)
        if isinstance(rasters, list):
            found.extend(raster_deliveries(list(rasters), service))
        if found:
            break
    return found


def _entry(shard: dict[str, object], key: str, href: str) -> object:
    body = shard.get(key)
    return body.get(href) if isinstance(body, dict) else None


def looks_up(source: Source) -> bool:
    """Return whether a source is worth looking up in a tile service index."""
    return bool(source.href) and source.type in LOOKUP_TYPES
