"""The plugin's one window: open a map document, read the report, export one back."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from qgis.core import Qgis, QgsProject, QgsSettings
from qgis.PyQt.QtWidgets import (
    QCheckBox,
    QDialog,
    QDialogButtonBox,
    QFileDialog,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QMessageBox,
    QPlainTextEdit,
    QPushButton,
    QVBoxLayout,
)

from qgis_cng_map.core import export
from qgis_cng_map.core.document import DocumentError, parse
from qgis_cng_map.core.report import FAILED, LOADED
from qgis_cng_map.qgis_io import project as project_io
from qgis_cng_map.qgis_io import reader
from qgis_cng_map.qgis_io.log import log
from qgis_cng_map.qgis_io.network import FetchError, fetch

LAST_URL = "CngMap/last_url"
LAST_FOLDER = "CngMap/last_folder"
FILTER = "Map documents (*.map.json *.json);;All files (*)"


class MapDialog(QDialog):
    """Opens a .map.json into the project, and writes one back out."""

    def __init__(self, iface: Any, parent: Any = None) -> None:
        super().__init__(parent)
        self.iface = iface
        self.setWindowTitle("Cloud-Native Map")
        self.setMinimumSize(640, 460)
        settings = QgsSettings()
        layout = QVBoxLayout(self)
        layout.addWidget(QLabel("Map document URL or path"))
        row = QHBoxLayout()
        self.url = QLineEdit(str(settings.value(LAST_URL, "", type=str)))
        self.url.setPlaceholderText("https://maps.example.com/a-map.map.json")
        self.url.returnPressed.connect(self.open_url)
        row.addWidget(self.url)
        open_button = QPushButton("Open")
        open_button.clicked.connect(self.open_url)
        row.addWidget(open_button)
        browse = QPushButton("Open file…")
        browse.clicked.connect(self.open_file)
        row.addWidget(browse)
        layout.addLayout(row)
        self.fallback = QCheckBox(
            "Add OpenStreetMap tiles when the document's basemap style cannot be drawn"
        )
        self.fallback.setChecked(True)
        layout.addWidget(self.fallback)
        self.publishable = QCheckBox(
            "Export for publishing: leave out layers that read local files"
        )
        self.publishable.setToolTip(
            "Unchecked, the export is a working document: layers that read local files are "
            "written as `local` sources, valid only on this machine. Checked, those layers "
            "are left out so the document is publishable."
        )
        layout.addWidget(self.publishable)
        layout.addWidget(QLabel("Conversion report"))
        self.report = QPlainTextEdit()
        self.report.setReadOnly(True)
        layout.addWidget(self.report, 1)
        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Close)
        export_button = buttons.addButton("Export project…", QDialogButtonBox.ButtonRole.ActionRole)
        export_button.clicked.connect(self.export_project)
        buttons.rejected.connect(self.reject)
        layout.addWidget(buttons)

    def open_url(self) -> None:
        """Read the document named in the URL field."""
        href = self.url.text().strip()
        if not href:
            return
        QgsSettings().setValue(LAST_URL, href)
        try:
            raw = fetch(href)
        except FetchError as error:
            self._fail(str(error))
            return
        self._open(raw, href)

    def open_file(self) -> None:
        """Read a document from disk."""
        settings = QgsSettings()
        folder = str(settings.value(LAST_FOLDER, "", type=str))
        path, _selected = QFileDialog.getOpenFileName(self, "Open a map document", folder, FILTER)
        if not path:
            return
        settings.setValue(LAST_FOLDER, str(Path(path).parent))
        self.url.setText(path)
        try:
            raw = Path(path).read_bytes()
        except OSError as error:
            self._fail(str(error))
            return
        self._open(raw, Path(path).as_uri())

    def _open(self, raw: bytes, base: str) -> None:
        try:
            document = parse(raw, base)
        except DocumentError as error:
            self._fail(f"{base}: {error}")
            return
        report = project_io.open_document(
            document,
            QgsProject.instance(),
            self.iface.mapCanvas() if self.iface is not None else None,
            add_fallback_basemap=self.fallback.isChecked(),
        )
        self.report.setPlainText(report.as_text())
        log(report.as_text(), Qgis.MessageLevel.Info)
        counts = report.counts
        self._message(
            f"Opened {document.title}: {counts.get(LOADED, 0)} layers as asked, "
            f"{sum(value for key, value in counts.items() if key not in {LOADED})} with losses "
            "or skipped. See the report.",
            Qgis.MessageLevel.Success if counts.get(FAILED, 0) == 0 else Qgis.MessageLevel.Warning,
        )

    def export_project(self) -> None:
        """Write the current project as a map document."""
        canvas = self.iface.mapCanvas() if self.iface is not None else None
        node = self._selected_group()
        draft = reader.read(QgsProject.instance(), canvas, node)
        document, notes = export.build(draft, published=self.publishable.isChecked())
        settings = QgsSettings()
        folder = str(settings.value(LAST_FOLDER, "", type=str))
        path, _selected = QFileDialog.getSaveFileName(
            self, "Save the map document", str(Path(folder) / "project.map.json"), FILTER
        )
        if not path:
            return
        settings.setValue(LAST_FOLDER, str(Path(path).parent))
        try:
            Path(path).write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
        except OSError as error:
            self._fail(str(error))
            return
        lines = [f"Wrote {path}", f"{len(document.get('layers', []))} layers"]
        lines += [f"- {note}" for note in notes]
        self.report.setPlainText("\n".join(lines))
        log("\n".join(lines), Qgis.MessageLevel.Info)

    def _selected_group(self) -> Any:
        """Return the layer tree group the user selected, or None for the whole project."""
        if self.iface is None:
            return None
        view = getattr(self.iface, "layerTreeView", None)
        node = view().currentNode() if view is not None else None
        from qgis.core import QgsLayerTreeGroup

        return node if isinstance(node, QgsLayerTreeGroup) and node.parent() is not None else None

    def _fail(self, message: str) -> None:
        self.report.setPlainText(message)
        QMessageBox.warning(self, "Cloud-Native Map", message)

    def _message(self, text: str, level: Any) -> None:
        if self.iface is None:
            return
        self.iface.messageBar().pushMessage("Cloud-Native Map", text, level, 8)
