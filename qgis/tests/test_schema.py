"""Validate what the export writes against the spec's own JSON Schema."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from qgis_cng_map.core.document import parse
from qgis_cng_map.core.export import build as export_build
from tests.simulate import draft_of

EXAMPLES = Path(__file__).parent / "examples"
SCHEMA = EXAMPLES / "schema.json"
jsonschema = pytest.importorskip("jsonschema")


def validate(document: dict) -> None:
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    jsonschema.validate(document, schema)


@pytest.mark.parametrize("name", ["simple.map.json", "remix.map.json"])
def test_the_examples_validate(name):
    validate(json.loads((EXAMPLES / name).read_text(encoding="utf-8")))


@pytest.mark.parametrize("name", ["simple.map.json", "remix.map.json"])
def test_an_exported_document_validates(name):
    original = parse((EXAMPLES / name).read_text(encoding="utf-8"))
    document, _notes = export_build(draft_of(original))
    validate(document)
