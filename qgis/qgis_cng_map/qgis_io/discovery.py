"""Ask a tile service whether it serves another delivery of a source.

One lookup shard per distinct URL spelling, cached for the session, with a
transfer timeout. Every failure is swallowed: a map must load the same with
the service unreachable as with no service at all.
"""

from __future__ import annotations

from typing import Any

from qgis_cng_map.core.discovery import (
    SERVICE,
    Discovered,
    deliveries,
    looks_up,
    shard_url,
)
from qgis_cng_map.core.document import Source
from qgis_cng_map.qgis_io.network import FetchError, fetch_json

# A lookup shard is a few kilobytes, so the wait before giving up is short.
TIMEOUT_MS = 8000

__all__ = ["TIMEOUT_MS", "TileService", "looks_up", "tile_limits"]


class TileService:
    """A tile service's href index, fetched once per shard per session."""

    def __init__(self, service: str = SERVICE, fetch: Any = None) -> None:
        self.service = service
        self._fetch = fetch if fetch is not None else _fetch_shard
        self._shards: dict[str, dict[str, Any]] = {}
        self._failed = False

    def find(self, source: Source) -> Discovered | None:
        """Return another delivery of ``source``, or None.

        Returns None for anything the index cannot hold, and for every
        failure, so a caller never has to handle one.
        """
        if self._failed or not looks_up(source) or not source.href:
            return None
        url = shard_url(source.href, self.service)
        shard = self._shards.get(url)
        if shard is None:
            shard = self._read(url)
            self._shards[url] = shard
        found = deliveries(source.href, shard, self.service)
        return found[0] if found else None

    def _read(self, url: str) -> dict[str, Any]:
        try:
            return self._fetch(url)
        except (FetchError, OSError, ValueError):
            # One failure is enough: the service is unreachable or changed.
            self._failed = True
            return {}


def _fetch_shard(url: str) -> dict[str, Any]:
    """Fetch one lookup shard with a short transfer timeout."""
    return fetch_json(url, timeout_ms=TIMEOUT_MS)


def tile_limits(service: str, identifier: str) -> tuple[int | None, int | None]:
    """Return the zoom range a discovered vector tileset declares, or (None, None).

    The TileJSON is a second small request, and only sharpens the layer: a
    failure leaves QGIS its default zoom range.
    """
    url = f"{service.rstrip('/')}/vector/{identifier}/tilejson.json"
    try:
        document = fetch_json(url, timeout_ms=TIMEOUT_MS)
    except (FetchError, OSError, ValueError):
        return None, None
    minzoom, maxzoom = document.get("minzoom"), document.get("maxzoom")
    return (
        int(minzoom) if isinstance(minzoom, int | float) else None,
        int(maxzoom) if isinstance(maxzoom, int | float) else None,
    )
