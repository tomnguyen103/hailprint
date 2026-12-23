# Getting started

This guide sets up the pipeline and the site on one machine and runs one storm date end to end.

## Requirements

- Python 3.12 (`requires-python = ">=3.12,<3.13"` in `pyproject.toml`).
- [uv](https://docs.astral.sh/uv/) for the Python environment.
- Node.js and npm for the site under `site/`. The repo pins no Node version; the site builds with Vite 8 and TypeScript 7.
- `make` is optional. Each target in the `Makefile` is one command that you can run directly.

## Install

```bash
make setup                                  # uv sync
cd site && npm ci                           # site packages from the lockfile
```

## Data

Every data path hangs from the repo root (`src/hailprint/paths.py`), so a command writes under `data/` and `out/` from any working directory. `data/`, `out/`, and `site/data/` are gitignored.

| Data | Source | How it arrives |
|---|---|---|
| MESH 12Z files | NOAA MRMS bucket `noaa-mrms-pds` on S3 | `hailprint ingest` downloads them with anonymous access |
| SPC WCM hail database | `1955-2025_hail.csv.zip` from the SPC WCM page | `hailprint candidates` downloads it to `data/raw/spc/` |
| SPC daily hail CSVs | SPC storm report pages | `candidates`, `score`, and `publish` download them; days older than `FRESH_DAYS` stay cached in `data/raw/spc/daily/` |
| HCAD parcels | HCAD GIS downloads (hcad.org/pdata/pdata-gis-downloads.html) | Manual: extract `Parcels.gdb` to `data/raw/hcad/extracted/Parcels.gdb` |

The HCAD gdb is necessary only for `hailprint parcels`. Without it, `publish` writes the site files without ZIP counts.

## Commands

```bash
uv run hailprint ingest 2024-05-28          # swath file for one or more storm dates; add --plot for the PNG
uv run hailprint index                      # archive index from one S3 bucket listing
uv run hailprint candidates --top 20        # ranked candidate days; needs `index` first
uv run hailprint candidates --missing       # candidate days with a 12Z file and no swath file, newest first
uv run hailprint parcels 2024-05-28         # parcel count per size class; needs `ingest` for that date and the HCAD gdb
uv run hailprint score --radius-km 5        # scores every swath file against the SPC daily CSVs
uv run hailprint warnings 2024-05-28        # NWS warning polygons for one or more storm dates; `--missing` fills the gaps
uv run hailprint eaglei 2025                # EAGLE-I year CSV streamed once, metro rows kept; one manual run per new year
uv run hailprint power --missing            # customers out per metro county and step for each swath date with a closed window
uv run hailprint odin                       # one ODIN snapshot into the UTC day file
uv run hailprint internet 2024-05-17        # IODA county reachability for one or more storm dates from 2022-03 to 2024-05; `--missing` fills the gaps
uv run hailprint publish                    # needs `ingest` and `candidates`; writes site/data/ (ZIP counts only where `parcels` ran); `--with-internet` adds internet.json
uv run hailprint live                       # live files under site/data/live/ (24 h MESH, SPC, HGX warnings, ODIN), now.json last
uv run hailprint cloud nightly              # syncs Supabase S3 state/public down, runs nightly pipeline, syncs state up on every exit and public up on publish exit 0 or 3
uv run hailprint cloud odin                 # syncs today's ODIN day file down, runs `odin`, syncs that file up
uv run hailprint cloud backfill             # syncs state/public down, runs warnings/eaglei/power/internet/publish, syncs state up on every exit and public up on publish exit 0 or 3
uv run hailprint cloud live                 # syncs public live/ down, runs `live`, syncs changed live/ keys up with now.json last
```

A first run for one storm date:

1. Run `uv run hailprint index`.
2. Run `uv run hailprint candidates --top 20`.
3. Run `uv run hailprint ingest 2024-05-28`.
4. Run `uv run hailprint score`. This step is optional: `publish` does not read the score files.
5. Run `uv run hailprint publish`. A storm date with no SPC daily CSV prints `no SPC daily CSV, skipped` and gets no site files.
6. Run `cd site && npm run dev` and open http://localhost:5173.

## Checks

```bash
make lint                                   # ruff check . && ruff format --check . && pyright
make test                                   # uv run pytest -q
make site                                   # cd site && npm ci && npx playwright install chromium && npm run check && npm run test:e2e
make trigger                                # npm ci && npm run check: type check of trigger/ and trigger.config.ts
```

`npm run check` in `site/` runs the three type checks (`src`, the Vite config, and `e2e`), the Vitest suite, and the production build. `npm run test:e2e` runs the Playwright browser tests in `site/e2e/` in Chromium. Playwright starts a Vite dev server on port 4174 with `VITE_DATA_BASE=/data/`, and the test serves the fixture files under `site/e2e/fixtures/`. Run `npx playwright install chromium` once before the first run. `npm run test:e2e:prod` runs the same tests against the production build.

Tests that need downloaded data skip when the data is absent. The markers live in `tests/conftest.py`:

- `needs_raw_mesh` needs the 12Z GRIB2 file under `data/raw/mesh/`.
- `needs_wcm` needs the SPC WCM zip under `data/raw/spc/`.
- `needs_hcad` needs the HCAD gdb and the 2024-05-28 swath file.
- `needs_eaglei` needs the EAGLE-I 2024 Parquet under `data/derived/eaglei/`.
- `needs_network` runs only with `HAILPRINT_NETWORK=1`.

The wall-clock benchmark in `tests/test_parcels.py` runs only with `HAILPRINT_RUN_BENCHMARKS=1`.

`tests/test_parcels.py` uses the committed fixture `tests/fixtures/parcels_sample.gpkg`, so the parcel logic runs without HCAD data.

## Next

- [operations.md](operations.md) covers Trigger.dev schedules, Supabase Storage buckets, and environment variables.
- [site/README.md](../site/README.md) covers the site routes, the basemap, and the dev harness.
- [GLOSSARY.md](../GLOSSARY.md) defines the domain terms.
