"""Resolve the references of a map document, and name the files behind them."""

from __future__ import annotations

import posixpath
from urllib.parse import urljoin, urlsplit

_LOCAL_SCHEMES = ("", "file")


def absolute_href(href: str, base: str | None) -> str:
    """Return ``href`` resolved against ``base``.

    A document with no retrieval URL has no base, so a relative reference
    stays as it is and the plan reports it.
    """
    if base is None or is_absolute(href):
        return href
    return urljoin(base, href)


def is_absolute(href: str) -> bool:
    """Return whether ``href`` carries its own scheme."""
    return bool(urlsplit(href).scheme)


def is_remote(href: str) -> bool:
    """Return whether ``href`` names something QGIS reads over the network."""
    return urlsplit(href).scheme in {"http", "https", "ftp", "s3", "gs", "az"}


def is_local(href: str) -> bool:
    """Return whether ``href`` names a file on this machine."""
    return urlsplit(href).scheme in _LOCAL_SCHEMES


def local_path(href: str) -> str:
    """Return the filesystem path of a local href."""
    parts = urlsplit(href)
    if parts.scheme == "file":
        return parts.path
    return href


def vsicurl_path(href: str) -> str:
    """Return the GDAL path that reads ``href``, over the network or on disk."""
    if is_remote(href):
        return f"/vsicurl/{href}"
    return local_path(href)


def extension(href: str) -> str:
    """Return the lower-case file extension of an href, without the dot."""
    name = posixpath.basename(urlsplit(href).path)
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""
