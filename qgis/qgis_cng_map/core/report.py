"""What happened to each layer, for the dialog and the QGIS log."""

from __future__ import annotations

from dataclasses import dataclass, field

LOADED = "loaded"
PARTIAL = "partial"
SKIPPED = "skipped"
FAILED = "failed"


@dataclass
class LayerReport:
    """One layer's outcome, with every lossy step named."""

    layer_id: str
    title: str
    source_type: str
    status: str = LOADED
    mapping: str = ""
    notes: list[str] = field(default_factory=list)

    def note(self, text: str) -> None:
        """Add one line about this layer."""
        self.notes.append(text)

    def downgrade(self, status: str) -> None:
        """Lower the status, never raise it."""
        order = {LOADED: 0, PARTIAL: 1, SKIPPED: 2, FAILED: 3}
        if order[status] > order[self.status]:
            self.status = status


@dataclass
class Report:
    """The outcome of opening or exporting one map document."""

    title: str = ""
    layers: list[LayerReport] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)

    def add(self, report: LayerReport) -> LayerReport:
        """Record one layer's outcome and return it."""
        self.layers.append(report)
        return report

    def note(self, text: str) -> None:
        """Add one line about the document as a whole."""
        self.notes.append(text)

    @property
    def counts(self) -> dict[str, int]:
        """Return how many layers ended in each status."""
        found: dict[str, int] = {}
        for layer in self.layers:
            found[layer.status] = found.get(layer.status, 0) + 1
        return found

    def as_text(self) -> str:
        """Return the report as plain text, for the log and the dialog."""
        lines = [f"Map: {self.title}"] if self.title else []
        lines += [f"- {note}" for note in self.notes]
        for layer in self.layers:
            lines.append(f"[{layer.status}] {layer.title} ({layer.source_type}) {layer.mapping}")
            lines += [f"    - {note}" for note in layer.notes]
        return "\n".join(lines)
