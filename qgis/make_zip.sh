#!/bin/sh
# Build the installable QGIS plugin zip at dist/qgis_cng_map.zip.
# QGIS wants a single top-level folder (the plugin package) in the zip.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(dirname "$here")"
out_dir="$repo_root/dist"
pkg=qgis_cng_map
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

cp -R "$here/$pkg" "$stage/$pkg"
find "$stage/$pkg" \( -name __pycache__ -o -name '*.pyc' -o -name .DS_Store \) \
  -prune -exec rm -rf {} +

mkdir -p "$out_dir"
rm -f "$out_dir/$pkg.zip"
(cd "$stage" && zip -r -X -q "$out_dir/$pkg.zip" "$pkg")
unzip -l "$out_dir/$pkg.zip" | head -5
echo "Wrote $out_dir/$pkg.zip"
