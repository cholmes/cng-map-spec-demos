"""Open and export map documents inside QGIS, with no QGIS window.

Run it with the Python that ships inside QGIS:

    scripts/qgis-python.sh scripts/smoke_qgis.py

The script opens each document in tests/examples, then a document it writes
itself over local files, and prints the conversion report of each. It then
exports the project it built and prints the document and the export notes.
Pass --network to let it reach the documents' hosts; without it, remote
layers fail and the script reports that as the expected outcome.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from qgis.core import QgsApplication, QgsProject  # noqa: E402

from qgis_cng_map.core.document import parse  # noqa: E402
from qgis_cng_map.core.export import build as export_build  # noqa: E402
from qgis_cng_map.qgis_io import project as project_io  # noqa: E402
from qgis_cng_map.qgis_io import reader  # noqa: E402

POINTS = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "properties": {"name": "Abraco", "roaster": "own", "cups": 12},
            "geometry": {"type": "Point", "coordinates": [-73.985, 40.727]},
        },
        {
            "type": "Feature",
            "properties": {"name": "Ninth Street", "roaster": "other", "cups": 40},
            "geometry": {"type": "Point", "coordinates": [-73.983, 40.729]},
        },
    ],
}


def fixtures(folder: Path) -> dict[str, str]:
    """Write one file per file-backed source type, and return their URIs."""
    from osgeo import gdal

    gdal.UseExceptions()
    data = folder / "shops.geojson"
    data.write_text(json.dumps(POINTS), encoding="utf-8")
    written = {"geojson": data.as_uri()}
    for driver, name, key in (
        ("FlatGeobuf", "shops.fgb", "flatgeobuf"),
        ("Parquet", "shops.parquet", "geoparquet"),
        ("PMTiles", "shops.pmtiles", "pmtiles"),
    ):
        try:
            gdal.VectorTranslate(str(folder / name), str(data), format=driver)
        except RuntimeError as error:
            print(f"  (no {key} fixture: {error})")
            continue
        written[key] = (folder / name).as_uri()
    raster = folder / "band.tif"
    try:
        dataset = gdal.GetDriverByName("GTiff").Create(str(raster), 8, 8, 1, gdal.GDT_Byte)
        dataset.SetGeoTransform((-74.01, 0.005, 0, 40.735, 0, -0.00187))
        dataset.GetRasterBand(1).WriteRaster(0, 0, 8, 8, bytes(range(64)))
        dataset = None
        written["cog"] = raster.as_uri()
    except RuntimeError as error:
        print(f"  (no cog fixture: {error})")
    return written


def file_layers(paths: dict[str, str]) -> list[dict[str, object]]:
    """Return one layer per written fixture, to exercise each source reader."""
    layers: list[dict[str, object]] = []
    for kind, href in paths.items():
        if kind == "geojson":
            continue
        source: dict[str, object] = {"type": kind, "href": href}
        if kind == "pmtiles":
            source["data_type"] = "vector"
        if kind == "cog":
            # More bands and ranges than QGIS draws here, plus a resampling
            # this plugin does not apply: the report must name each loss.
            source.update(
                {
                    "bidx": [1, 1, 1],
                    "rescale": [[0, 63], [0, 63]],
                    "colormap_name": "viridis",
                    "nodata": 0,
                    "resampling": "bilinear",
                }
            )
        layers.append({"id": f"{kind}-layer", "title": f"{kind} source", "source": source})
    return layers


def local_document(folder: Path) -> str:
    """Write a document whose layers are files on disk, so no network is needed."""
    paths = fixtures(folder)
    data = Path(folder) / "shops.geojson"
    document = {
        "map_version": "0.1.0",
        "type": "Map",
        "title": "Local smoke test",
        "view": {"center": [-73.985, 40.727], "zoom": 14},
        "extent": {"bbox": [-74.01, 40.72, -73.97, 40.735], "zoom_range": [10, 18]},
        "basemap": {
            "id": "basemap",
            "title": "OSM",
            "source": {
                "type": "xyz",
                "href": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
                "format": "png",
                "max_tile_zoom": 19,
            },
        },
        "groups": [{"id": "shops", "title": "Shops", "visibility_mode": "exclusive"}],
        "layers": [
            {
                "id": "by-roaster",
                "title": "Shops by roaster",
                "group": "shops",
                "minzoom": 11,
                "maxzoom": 18,
                "opacity": 0.8,
                "source": {"type": "geojson", "href": data.as_uri()},
                "style": {
                    "layers": [
                        {
                            "id": "dots",
                            "type": "circle",
                            "source": "data",
                            "filter": ["==", ["get", "roaster"], "own"],
                            "paint": {
                                "circle-color": [
                                    "match",
                                    ["get", "roaster"],
                                    "own",
                                    "#d9664e",
                                    "#4e7bd9",
                                ],
                                "circle-radius": 7,
                                "circle-stroke-color": "#ffffff",
                                "circle-stroke-width": 1.5,
                            },
                        }
                    ]
                },
                "popup": {"attributes": ["name", "roaster"]},
            },
            {
                "id": "hillshade",
                "title": "Hillshade overlay",
                "source": {
                    "type": "xyz",
                    "href": "https://tiles.example.com/hillshade/{z}/{x}/{y}.webp",
                    "format": "webp",
                    "min_tile_zoom": 2,
                    "max_tile_zoom": 15,
                },
                "opacity": 0.5,
                "minzoom": 8,
                "maxzoom": 16,
            },
            {
                "id": "all-shops",
                "title": "All shops",
                "group": "shops",
                "visible": False,
                "source": {"type": "geojson", "data": POINTS},
                "style": {
                    "layers": [
                        {
                            "id": "graduated",
                            "type": "circle",
                            "source": "data",
                            "paint": {
                                "circle-color": [
                                    "step",
                                    ["get", "cups"],
                                    "#eeeeee",
                                    20,
                                    "#999999",
                                ],
                                "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 3, 16, 9],
                            },
                        }
                    ]
                },
            },
            *file_layers(paths),
        ],
    }
    path = folder / "local.map.json"
    path.write_text(json.dumps(document, indent=2), encoding="utf-8")
    return str(path)


def open_one(path: Path, canvas: object = None, service: object = False) -> int:
    """Open one document into a fresh project, print its report, export it back."""
    project = QgsProject.instance()
    project.clear()
    document = parse(path.read_bytes(), path.as_uri())
    print(f"\n=== open {path.name} " + "=" * 40)
    report = project_io.open_document(
        document, project, canvas, add_fallback_basemap=False, service=service
    )
    print(report.as_text())
    print(f"--- counts: {report.counts}")
    print(f"--- project layers: {[layer.name() for layer in project.mapLayers().values()]}")
    draft = reader.read(project, canvas)
    exported, notes = export_build(draft)
    print(f"=== export {path.name} " + "=" * 38)
    print(json.dumps(exported, indent=2))
    for note in notes:
        print(f"  ! {note}")
    return len(project.mapLayers())


class FakeService:
    """A tile service index with one entry, so discovery runs without a network."""

    service = "https://tiles.example.com"

    def __init__(self, href: str, identifier: str = "example/roads") -> None:
        self.href = href
        self.identifier = identifier

    def find(self, source: object) -> object:
        """Return the one delivery this fake index holds, or None."""
        from qgis_cng_map.core.discovery import vector_deliveries

        if getattr(source, "href", None) != self.href:
            return None
        return vector_deliveries([self.identifier], self.service)[0]

    def limits(self, _service: str, _identifier: str) -> tuple[int, int]:
        """Return the zoom range the fake tileset declares."""
        return 0, 14


def discovery_document(folder: Path, href: str) -> str:
    """Write a document whose only layer has a degraded delivery and no alternate."""
    document = {
        "map_version": "0.1.0",
        "type": "Map",
        "title": "Discovery smoke test",
        "thumbnail": "data:image/png;base64,iVBORw0KGgo=",
        "view": {"center": [-61.37, 15.42], "zoom": 10},
        "layers": [
            {
                "id": "roads",
                "title": "Roads",
                "source": {"type": "pmtiles", "href": href, "data_type": "vector"},
            }
        ],
    }
    path = folder / "discovery.map.json"
    path.write_text(json.dumps(document, indent=2), encoding="utf-8")
    return str(path)


# A real archive this service serves, for the --network run.
LIVE_ARCHIVE = "https://data.source.coop/fieldmaps/subnational/iso3/dma/adm_lines.pmtiles"


def main() -> int:
    """Run the smoke test and return a process exit code."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--network", action="store_true", help="reach the documents' hosts")
    arguments = parser.parse_args()
    app = QgsApplication([], False)
    app.initQgis()
    try:
        with tempfile.TemporaryDirectory() as folder:
            built = open_one(Path(local_document(Path(folder))))
            if built == 0:
                print("FAIL: the local document built no layers", file=sys.stderr)
                return 1
            # Discovery against a canned service: no network, deterministic.
            fake_href = "https://data.example.com/roads.pmtiles"
            open_one(
                Path(discovery_document(Path(folder), fake_href)),
                service=FakeService(fake_href),
            )
            if arguments.network:
                # The same path against the live tiles.portolan-sdi.org index.
                open_one(
                    Path(discovery_document(Path(folder), LIVE_ARCHIVE)),
                    service=None,
                )
                for name in sorted((ROOT / "tests" / "examples").glob("*.map.json")):
                    open_one(name)
    finally:
        app.exitQgis()
    print("\nOK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
