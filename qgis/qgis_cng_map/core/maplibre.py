"""Split a whole MapLibre style into the parts QGIS can draw.

QGIS cannot render a MapLibre style document. It can render one vector tile
layer per tiled source, with the style converted by
``QgsMapBoxGlStyleConverter``. This module finds each source a basemap style
reads and the style layers that draw it, so ``qgis_io.basemap`` can build
those layers.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from qgis_cng_map.core.hrefs import absolute_href
from qgis_cng_map.core.tiles import TileSet

PMTILES_SCHEME = "pmtiles://"


@dataclass(frozen=True)
class StyleSource:
    """One source of a style document, with the tile URL it reads."""

    id: str
    kind: str
    tiles: tuple[str, ...] = ()
    url: str | None = None
    minzoom: int | None = None
    maxzoom: int | None = None
    attribution: str | None = None

    @property
    def vector(self) -> bool:
        """Return whether the source delivers vector tiles."""
        return self.kind == "vector"


@dataclass
class SplitStyle:
    """A style document split into one style per source."""

    sources: list[StyleSource] = field(default_factory=list)
    by_source: dict[str, dict[str, Any]] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)
    glyphs: str | None = None
    sprite: str | None = None


def split(style: dict[str, Any], base: str | None = None, *, basemap: bool = True) -> SplitStyle:
    """Split a MapLibre style into one style document per tiled source.

    A ``background`` layer goes with the first source. In an **overlay** style
    it is dropped instead, per the spec: a background covers everything below
    it, which for an overlay means the basemap. A layer on a source QGIS
    cannot read is reported in ``notes``.
    """
    result = SplitStyle(
        glyphs=style.get("glyphs") if isinstance(style.get("glyphs"), str) else None,
        sprite=absolute_href(str(style["sprite"]), base)
        if isinstance(style.get("sprite"), str)
        else None,
    )
    raw = style.get("sources")
    sources = raw if isinstance(raw, dict) else {}
    for source_id, source in sources.items():
        if isinstance(source, dict):
            result.sources.append(_source(str(source_id), source, base))
    usable = [source.id for source in result.sources if source.kind in {"vector", "raster"}]
    first = usable[0] if usable else None
    layers = style.get("layers")
    for layer in layers if isinstance(layers, list) else []:
        if not isinstance(layer, dict):
            continue
        source_id = str(layer.get("source")) if layer.get("source") is not None else None
        if layer.get("type") == "background":
            if not basemap:
                result.notes.append(
                    f"Style layer {layer.get('id')!r} is a background, which an overlay style "
                    "must not keep: it would cover the basemap. Dropped."
                )
                continue
            source_id = first
        if source_id is None or source_id not in usable:
            result.notes.append(
                f"Style layer {layer.get('id')!r} reads source {layer.get('source')!r}, "
                "which QGIS cannot draw; skipped."
            )
            continue
        target = result.by_source.setdefault(
            source_id, {"version": 8, "name": style.get("name", ""), "layers": []}
        )
        target["layers"].append(layer)
    return result


def _source(source_id: str, source: dict[str, Any], base: str | None) -> StyleSource:
    tiles = source.get("tiles")
    url = source.get("url")
    return StyleSource(
        id=source_id,
        kind=str(source.get("type") or ""),
        tiles=tuple(
            absolute_href(str(item), base)
            for item in (tiles if isinstance(tiles, list) else [])
            if isinstance(item, str)
        ),
        url=absolute_href(url, base) if isinstance(url, str) else None,
        minzoom=_whole(source.get("minzoom")),
        maxzoom=_whole(source.get("maxzoom")),
        attribution=source.get("attribution")
        if isinstance(source.get("attribution"), str)
        else None,
    )


def _whole(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return int(value)


def zoom_range(source: StyleSource, tiles: TileSet | None = None) -> tuple[int | None, int | None]:
    """Return the zoom range a style source serves, its own declaration winning.

    A MapLibre source's ``minzoom``/``maxzoom`` override the TileJSON it
    points at; where it declares neither, the TileJSON's range is the one the
    archive actually holds. Dropping that range leaves a client claiming a
    depth the tiles do not go to, which is what the layer then asks for.
    """
    if tiles is None:
        return source.minzoom, source.maxzoom
    return (
        source.minzoom if source.minzoom is not None else tiles.minzoom,
        source.maxzoom if source.maxzoom is not None else tiles.maxzoom,
    )


def style_layers(style: dict[str, Any]) -> list[dict[str, Any]]:
    """Return the ``layers`` of a style document, per the spec's four-key rule.

    Only ``layers``, ``sprite``, ``glyphs`` and ``font-faces`` apply from a
    referenced style; this returns the first of them.
    """
    layers = style.get("layers")
    return (
        [layer for layer in layers if isinstance(layer, dict)] if isinstance(layers, list) else []
    )
