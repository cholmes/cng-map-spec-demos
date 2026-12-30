from __future__ import annotations

import pytest

from qgis_cng_map.core.zoom import (
    OGC_PIXEL_SIZE,
    ZOOM_ZERO_RESOLUTION,
    resolution,
    scale_for_zoom,
    scale_range,
    zoom_for_resolution,
    zoom_for_scale,
    zoom_range,
)


def test_resolution_matches_the_formula_in_the_spec():
    assert resolution(0, 0) == pytest.approx(ZOOM_ZERO_RESOLUTION)
    assert resolution(1, 0) == pytest.approx(ZOOM_ZERO_RESOLUTION / 2)
    # 156543.03392 * cos(48.2) / 2^10
    assert resolution(10, 48.2) == pytest.approx(101.8955, rel=1e-5)


def test_zoom_and_resolution_invert_each_other():
    for zoom in (0, 3.5, 10, 18, 24):
        assert zoom_for_resolution(resolution(zoom, 40.0), 40.0) == pytest.approx(zoom)


def test_scale_uses_the_ogc_pixel_size():
    assert scale_for_zoom(10, 0) == pytest.approx(resolution(10, 0) / OGC_PIXEL_SIZE)
    assert zoom_for_scale(scale_for_zoom(14, 51.5), 51.5) == pytest.approx(14)


def test_a_zoom_range_becomes_a_scale_range_with_the_zoomed_out_limit_first():
    out, into = scale_range(11, 16, 48.2)
    assert out > into
    assert out == pytest.approx(scale_for_zoom(11, 48.2))
    assert into == pytest.approx(scale_for_zoom(16, 48.2))


def test_an_open_zoom_range_stays_open():
    assert scale_range(None, None, 0.0) == (None, None)
    assert scale_range(5, None, 0.0)[1] is None


def test_scales_round_trip_to_whole_zooms():
    out, into = scale_range(11, 16, 48.2)
    assert zoom_range(out, into, 48.2) == (11, 16)


def test_a_degenerate_scale_range_still_gives_a_usable_zoom_range():
    scale = scale_for_zoom(12, 0)
    assert zoom_range(scale, scale, 0.0) == (12, 13)


def test_latitude_changes_the_scale_of_one_zoom():
    assert scale_for_zoom(12, 60.0) < scale_for_zoom(12, 0.0)
