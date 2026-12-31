"""What happened to each layer, for the dialog and the QGIS log."""

from __future__ import annotations

from dataclasses import dataclass, field

# The spec's closed status vocabulary, spelled exactly as it spells it, so a
# map opened here and in another client is described the same way.
LOADING = "loading"
LOADED = "loaded"
HIDDEN = "hidden"
HIDDEN_BY_GROUP = "hidden-by-group"
APPROXIMATED = "approximated"
SKIPPED = "skipped"
FAILED = "failed"
# How far each status is from "drawn as the document asks". A layer that is
# both hidden and approximated reports that it is hidden, with the
# approximation in its notes: a reader looking for a layer that is not on
# screen asks why it is not there before asking how it was drawn.
SEVERITY = {
    LOADING: 0,
    LOADED: 1,
    APPROXIMATED: 2,
    HIDDEN: 3,
    HIDDEN_BY_GROUP: 4,
    SKIPPED: 5,
    FAILED: 6,
}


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
        if SEVERITY[status] > SEVERITY[self.status]:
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
