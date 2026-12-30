"""Write to the QGIS log panel under one tag."""

from __future__ import annotations

from typing import Any

from qgis.core import Qgis, QgsMessageLog

LOG_TAG = "Cloud-Native Map"


def log(message: str, level: Any = Qgis.MessageLevel.Warning) -> None:
    """Add one line to the plugin's log panel."""
    QgsMessageLog.logMessage(message, LOG_TAG, level)
