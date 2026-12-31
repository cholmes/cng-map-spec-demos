"""Apply the render parameters of a ``cog`` source to a QGIS raster layer.

The spec borrows the STAC render extension's fields. QGIS honours a subset:
one band, a rescale, a nodata value, and a named colour ramp.
"""

from __future__ import annotations

from typing import Any

from qgis.core import (
    QgsColorRampShader,
    QgsRasterShader,
    QgsSingleBandGrayRenderer,
    QgsSingleBandPseudoColorRenderer,
    QgsStyle,
)

# Render Object fields this plugin applies. Any other field is reported.
# ``resampling`` is deliberately absent: nothing here applies it, and the spec
# makes it one of the four a client must honour or report by name.
APPLIED = ("bidx", "rescale", "nodata", "colormap_name")
# What to say about each of the required-core fields this plugin drops.
REQUIRED_CORE_NOTES = {
    "resampling": (
        "The source asks for {value!r} resampling, which this plugin does not apply: QGIS "
        "resamples with the provider's own default, so the pixels are not drawn as asked."
    )
}
# titiler colormap names, and the QGIS ramp each becomes.
RAMPS = {
    "viridis": "Viridis",
    "magma": "Magma",
    "inferno": "Inferno",
    "plasma": "Plasma",
    "blues": "Blues",
    "greens": "Greens",
    "greys": "Greys",
    "gray": "Greys",
    "reds": "Reds",
    "spectral": "Spectral",
    "rdylbu": "RdYlBu",
    "rdylgn": "RdYlGn",
    "terrain": "Spectral",
}


def apply_render_parameters(layer: Any, parameters: dict[str, Any]) -> list[str]:
    """Apply the render parameters to ``layer``, and return a note per lost field."""
    notes: list[str] = []
    provider = layer.dataProvider()
    band = _band(parameters)
    notes.extend(_collapsed(parameters))
    nodata = parameters.get("nodata")
    if isinstance(nodata, int | float) and not isinstance(nodata, bool):
        provider.setUseSourceNoDataValue(band, False)
        provider.setUserNoDataValue(band, [_range(float(nodata))])
    low, high = _rescale(parameters, layer, band)
    ramp_name = str(parameters.get("colormap_name") or "").lower()
    if ramp_name:
        ramp = QgsStyle.defaultStyle().colorRamp(RAMPS.get(ramp_name, ramp_name.title()))
        if ramp is None:
            notes.append(f"QGIS has no colour ramp named {ramp_name!r}; the band draws as grey.")
        else:
            layer.setRenderer(_pseudo_colour(layer, band, low, high, ramp))
    elif parameters.get("rescale") is not None:
        layer.setRenderer(QgsSingleBandGrayRenderer(provider, band))
        _stretch(layer, low, high)
    for name in parameters:
        if name in APPLIED or name in {"data_type"}:
            continue
        template = REQUIRED_CORE_NOTES.get(name)
        if template is not None:
            notes.append(template.format(value=parameters[name]))
            continue
        notes.append(f"Render parameter {name!r} has no QGIS equivalent in this plugin; ignored.")
    if parameters.get("colormap") is not None:
        notes.append("An inline colormap is not applied; give colormap_name instead.")
    return notes


def _collapsed(parameters: dict[str, Any]) -> list[str]:
    """Report the multi-band selections this plugin collapses to one band.

    QGIS draws one band with one stretch here, so a three-band ``bidx`` or a
    per-band ``rescale`` is approximated: the first entry is used and the rest
    are dropped. Naming the collapse is what the spec asks of a client that
    cannot honour ``bidx`` or ``rescale`` as written.
    """
    notes: list[str] = []
    bidx = parameters.get("bidx")
    if isinstance(bidx, list) and len(bidx) > 1:
        notes.append(
            f"The source selects bands {bidx!r}. This plugin draws one band, so only band "
            f"{bidx[0]!r} is drawn and the rest are dropped."
        )
    rescale = parameters.get("rescale")
    if isinstance(rescale, list) and len(rescale) > 1 and isinstance(rescale[0], list):
        notes.append(
            f"The source gives {len(rescale)} rescale ranges, one per band. This plugin "
            f"stretches one band, so only {rescale[0]!r} is applied."
        )
    return notes


def _band(parameters: dict[str, Any]) -> int:
    bidx = parameters.get("bidx")
    if isinstance(bidx, list) and bidx and isinstance(bidx[0], int):
        return int(bidx[0])
    if isinstance(bidx, int) and not isinstance(bidx, bool):
        return int(bidx)
    return 1


def _rescale(parameters: dict[str, Any], layer: Any, band: int) -> tuple[float, float]:
    rescale = parameters.get("rescale")
    pair: Any = rescale
    if isinstance(rescale, list) and rescale and isinstance(rescale[0], list):
        pair = rescale[0]
    if isinstance(pair, list) and len(pair) == 2:
        try:
            return float(pair[0]), float(pair[1])
        except (TypeError, ValueError):
            pass
    statistics = layer.dataProvider().bandStatistics(band)
    return float(statistics.minimumValue), float(statistics.maximumValue)


def _pseudo_colour(layer: Any, band: int, low: float, high: float, ramp: Any) -> Any:
    shader = QgsRasterShader()
    colour_ramp = QgsColorRampShader(low, high, ramp, QgsColorRampShader.Type.Interpolated)
    colour_ramp.classifyColorRamp(5, band)
    shader.setRasterShaderFunction(colour_ramp)
    return QgsSingleBandPseudoColorRenderer(layer.dataProvider(), band, shader)


def _stretch(layer: Any, low: float, high: float) -> None:
    renderer = layer.renderer()
    enhancement = (
        renderer.contrastEnhancement() if hasattr(renderer, "contrastEnhancement") else None
    )
    if enhancement is not None:
        enhancement.setMinimumValue(low)
        enhancement.setMaximumValue(high)


def _range(value: float) -> Any:
    from qgis.core import QgsRasterRange

    return QgsRasterRange(value, value)
