#!/usr/bin/env bash
# Run a script with the Python that ships inside QGIS, so PyQGIS imports.
#
#   scripts/qgis-python.sh scripts/smoke_qgis.py
#
# QGIS_APP names the app bundle on macOS; set QGIS_PYTHON on Linux, where the
# system Python usually has PyQGIS already.
set -euo pipefail

if [[ -n "${QGIS_PYTHON:-}" ]]; then
  exec env QT_QPA_PLATFORM=offscreen "$QGIS_PYTHON" "$@"
fi

app="${QGIS_APP:-$(ls -d /Applications/QGIS*.app 2>/dev/null | tail -1)}"
if [[ -z "$app" || ! -d "$app" ]]; then
  echo "No QGIS found. Set QGIS_APP to an app bundle, or QGIS_PYTHON to a Python with PyQGIS." >&2
  exit 1
fi

contents="$app/Contents"
python="$contents/MacOS/python3.12"
[[ -x "$python" ]] || python="$(ls "$contents"/MacOS/python3.* 2>/dev/null | tail -1)"
stdlib="$(ls -d "$contents"/Resources/python3.* | tail -1)"

# A conda or Homebrew GDAL and PROJ on PATH load plugins the bundle refuses,
# so the run drops them.
exec env -u PROJ_LIB -u PROJ_DATA -u GDAL_DATA -u GDAL_DRIVER_PATH \
  PYTHONPATH="$stdlib:$stdlib/lib-dynload:$stdlib/site-packages:$(pwd)" \
  QT_QPA_PLATFORM=offscreen \
  "$python" "$@"
