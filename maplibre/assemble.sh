#!/usr/bin/env bash
# Assembles the demo: this directory, the official MapLibre dist files, and the built plugin.
#
#   maplibre/assemble.sh [destination]   # default: ../site/maplibre
#
# Run `npm ci && npm run build` in ../cng-map-maplibre first; this script only copies.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
dest="${1:-$repo/site/maplibre}"
vendor="$repo/cng-map-maplibre/node_modules/maplibre-gl/dist"
plugin="$repo/cng-map-maplibre/dist"

[ -d "$vendor" ] || { echo "No maplibre-gl in cng-map-maplibre/node_modules: run npm ci there." >&2; exit 1; }
[ -d "$plugin" ] || { echo "No cng-map-maplibre/dist: run npm run build there." >&2; exit 1; }

mkdir -p "$dest/vendor" "$dest/cng-map-maplibre"
cp "$here/index.html" "$here/README.md" "$here/earthquakes.geojson" "$dest/"
cp "$vendor/maplibre-gl.mjs" "$vendor/maplibre-gl-worker.mjs" "$vendor/maplibre-gl.css" "$dest/vendor/"
cp "$plugin"/*.js "$plugin"/*.d.ts "$dest/cng-map-maplibre/"

echo "Assembled $dest"
