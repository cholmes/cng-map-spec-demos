# Agent notes

`qgis_cng_map/core` holds the document, zoom, style, tiles and export logic.
It must not import `qgis`, `PyQt` or `osgeo`; import-linter enforces this,
because the test suite imports the core without QGIS.

QGIS code goes in `qgis_io` (layers, project state, network) or `gui` (the one
window). Use fully scoped Qt enums such as `Qt.PenStyle.NoPen`, so the plugin
runs on Qt5 and Qt6.

Run `uv run pytest` and `ruff check .` before pushing. Run
`scripts/qgis-python.sh scripts/smoke_qgis.py` before pushing a change to
`qgis_io`, `gui` or `plugin.py`: the stdlib suite cannot catch those failures.

Keep each docstring to one summary line that says what the code does. Put the
reason for a change in the commit message.

The spec is the ground truth: <https://github.com/cholmes/cng-map-spec>. When
the spec leaves something open, write the decision in
`docs/spec-feedback.md` rather than only in code.
