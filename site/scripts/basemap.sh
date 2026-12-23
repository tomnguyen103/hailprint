#!/usr/bin/env bash
# Extract the metro county basemap from the Protomaps daily build.
# Output: site/public/basemap.pmtiles. The site builds and runs without it.
# Override the build with PROTOMAPS_BUILD=YYYYMMDD.pmtiles.
set -euo pipefail
exec uv run --no-project --python 3.12 python "$(dirname "$0")/basemap.py" "$@"
