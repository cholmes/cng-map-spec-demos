"""Cloud-Native Map: open and export .map.json documents in QGIS."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from qgis_cng_map.plugin import CngMapPlugin


def classFactory(iface: Any) -> CngMapPlugin:  # noqa: N802 - QGIS calls this name
    """Return the plugin instance. QGIS calls this when it loads the plugin."""
    from qgis_cng_map.plugin import CngMapPlugin

    return CngMapPlugin(iface)
