"""The plugin object QGIS loads: menu entries, toolbar button, and window."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from qgis.PyQt.QtGui import QIcon
from qgis.PyQt.QtWidgets import QAction

MENU = "&Cloud-Native Map"
_ICON = Path(__file__).parent / "icon.svg"


class CngMapPlugin:
    """Adds the Cloud-Native Map window to QGIS."""

    def __init__(self, iface: Any) -> None:
        self.iface = iface
        self.action: QAction | None = None
        self.export_action: QAction | None = None
        self.dialog: Any = None

    def initGui(self) -> None:
        """Create the menu entries and the toolbar button. QGIS calls this on load."""
        self.action = QAction(QIcon(str(_ICON)), "Open Map Document…", self.iface.mainWindow())
        self.action.setToolTip("Open a Cloud-Native Map document")
        self.action.triggered.connect(self._show)
        self.iface.addPluginToWebMenu(MENU, self.action)
        self.iface.addWebToolBarIcon(self.action)
        self.export_action = QAction("Export Map Document…", self.iface.mainWindow())
        self.export_action.triggered.connect(self._export)
        self.iface.addPluginToWebMenu(MENU, self.export_action)

    def unload(self) -> None:
        """Remove everything initGui added. QGIS calls this on unload."""
        if self.dialog is not None:
            self.dialog.close()
            self.dialog.deleteLater()
            self.dialog = None
        if self.action is not None:
            self.iface.removePluginWebMenu(MENU, self.action)
            self.iface.removeWebToolBarIcon(self.action)
            self.action.deleteLater()
            self.action = None
        if self.export_action is not None:
            self.iface.removePluginWebMenu(MENU, self.export_action)
            self.export_action.deleteLater()
            self.export_action = None

    def _window(self) -> Any:
        if self.dialog is None:
            from qgis_cng_map.gui.dialog import MapDialog

            self.dialog = MapDialog(self.iface, self.iface.mainWindow())
        return self.dialog

    def _show(self) -> None:
        window = self._window()
        window.show()
        window.raise_()
        window.activateWindow()

    def _export(self) -> None:
        window = self._window()
        self._show()
        window.export_project()
