"""Read a document over the network with the QGIS network settings."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from qgis.core import QgsBlockingNetworkRequest
from qgis.PyQt.QtCore import QUrl
from qgis.PyQt.QtNetwork import QNetworkRequest

from qgis_cng_map.core.hrefs import is_remote, local_path

TIMEOUT_MS = 30000


class FetchError(OSError):
    """The document could not be read."""


def fetch(href: str, timeout_ms: int = TIMEOUT_MS) -> bytes:
    """Return the bytes at ``href``, over HTTP or from a local file.

    Raises:
        FetchError: The request failed or the file could not be read.
    """
    if not is_remote(href):
        try:
            return Path(local_path(href)).read_bytes()
        except OSError as error:
            raise FetchError(f"{href}: {error}") from error
    request = QNetworkRequest(QUrl(href))
    request.setTransferTimeout(timeout_ms)
    blocking = QgsBlockingNetworkRequest()
    code = blocking.get(request)
    if code != QgsBlockingNetworkRequest.ErrorCode.NoError:
        raise FetchError(f"{href}: {blocking.errorMessage()}")
    reply = blocking.reply()
    status = reply.attribute(QNetworkRequest.Attribute.HttpStatusCodeAttribute)
    if status is not None and int(status) >= 400:
        raise FetchError(f"{href}: the server answered HTTP {int(status)}")
    return bytes(reply.content())


def fetch_json(href: str, timeout_ms: int = TIMEOUT_MS) -> dict[str, Any]:
    """Return the JSON object at ``href``.

    Raises:
        FetchError: The request failed, or the document is not a JSON object.
    """
    try:
        data = json.loads(fetch(href, timeout_ms))
    except ValueError as error:
        raise FetchError(f"{href}: not JSON ({error})") from error
    if not isinstance(data, dict):
        raise FetchError(f"{href}: not a JSON object")
    return data
