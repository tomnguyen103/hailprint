# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Hailprint draws the MRMS MESH hail swath over Harris County parcels and scores it against SPC
hail reports. Python 3.12 only (`requires-python = ">=3.12,<3.13"`), managed by `uv`.
Read `GLOSSARY.md` first and use its terms (storm date, daily max, 12Z file, size class, swath,
archive index, candidate day, parcel count) in code, tests, commits, and chat.

## Commands

```bash
make setup                                  # uv sync
make lint                                   # ruff check . && ruff format --check . && pyright
uv run pyright                              # type check src (basic mode); part of make lint
make test                                   # uv run pytest -q
uv run pytest tests/test_swath.py -q        # one file
uv run pytest tests/test_swath.py::test_name -q   # one test
uv run hailprint ingest 2024-05-28          # swath file for one or more storm dates; add --plot for the PNG
uv run hailprint index                      # archive index from one S3 bucket listing
uv run hailprint candidates --top 20        # needs `index` first; exits 3 when an SPC daily CSV fails and its day is left out
uv run hailprint parcels 2024-05-28         # needs `ingest` for that date and the HCAD gdb
uv run hailprint score --radius-km 5        # needs `ingest`; scores every swath file against SPC daily CSVs
uv run hailprint warnings --missing         # IEM storm-based warnings for each swath date with a closed impact window
uv run hailprint eaglei 2025                # EAGLE-I year CSV streamed once, metro rows kept; one manual run per new year
uv run hailprint power --missing            # customers out per metro county and step for each swath date with a closed impact window
uv run hailprint odin                       # one ODIN snapshot into the day file
uv run hailprint internet --missing         # IODA ping-slash24 reachability per metro county and step for each swath date with a closed impact window
uv run hailprint publish                    # needs `ingest` and `candidates`; writes site/data/ (ZIP counts only where `parcels` ran, warnings only where `warnings` ran, power only where `power` ran)
uv run hailprint publish --with-internet    # also writes internet.json where `internet` ran; cloud nightly passes it only when PUBLISH_INTERNET=1
uv run hailprint cloud nightly              # needs HAILPRINT_ROOT on a folder with no .git; syncs Supabase S3 state/public down, runs nightly pipeline, syncs state up on every exit and public up on publish exit 0 or 3; exits 3 when a step failed before a clean publish
uv run hailprint cloud odin                 # downloads the ODIN files of today and the next UTC day, runs `odin`, uploads only the slot, post-slot, and next-day keys
uv run hailprint cloud backfill             # needs HAILPRINT_ROOT on a folder with no .git; syncs state/public down, runs warnings/eaglei/power/internet/publish, syncs state up on every exit and public up on publish exit 0 or 3
uv run hailprint cloud parcels 2024-05-28    # uploads the parcel files of the dates to the state bucket; needs `parcels` for each date
uv run python api/live.py                   # serves GET /api/live on port 8787; the Vite dev server sends /api there
make site                                   # cd site && npm ci && npx playwright install chromium && npm run check && npm run test:e2e
cd site && npm run dev                      # Vite dev server at http://localhost:5173
cd site && npm run check                    # tsc --noEmit && tsc --noEmit -p tsconfig.node.json && tsc --noEmit -p tsconfig.e2e.json && vitest run && vite build
cd site && npm run test:e2e                 # Playwright (Chromium) against a Vite dev server on port 4174 with the fixture under site/e2e/fixtures/; run `npx playwright install chromium` once first
cd site && npm run test:e2e:prod            # the same tests against the production build
```

Tests that need downloaded data self-skip: `needs_raw_mesh` (the 12Z GRIB2 under
`data/raw/mesh/`), `needs_wcm` (the SPC WCM zip under `data/raw/spc/`), and `needs_hcad` (the
HCAD gdb and the 2024-05-28 swath file), all in `tests/conftest.py`. `needs_eaglei` needs the EAGLE-I 2024 Parquet. Live
network checks run with `HAILPRINT_NETWORK=1`, and the wall-clock benchmark runs with `HAILPRINT_RUN_BENCHMARKS=1`. `tests/test_parcels.py` uses the committed fixture
`tests/fixtures/parcels_sample.gpkg`, so parcel logic is testable without HCAD data.
`tests/test_outputs_clean.py` scans every file in `out/`, `data/derived/`, and `site/data/` for owner
fields and the word "damage", and every published file for `NaN` and `Infinity`.

## Architecture

Data flow, one module per step (`src/hailprint/`):

```
mesh.py       S3 (noaa-mrms-pds, anonymous) -> gz GRIB2 -> eccodes decode -> xarray cropped to Harris bbox
   |          key_for(storm_date) picks the single D+1 12:00 UTC MESH_Max_1440min file; sentinel -1 masked to NaN; decode raises for a cropped cell of -3 (no radar coverage) or above MAX_MESH_MM; list_objects() is the one S3 listing (archive.py and cloud.py use it)
swath.py      daily max raster -> one dissolved polygon per size class (7 nested thresholds) -> GeoParquet
reports.py    SPC preliminary hail CSV for the day -> points with county and state; nearby_reports keeps BUFFER_KM = 50 km around the outline (buffer only), harris_reports keeps
              Harris, TX by county and state name (name only, as the WCM count does)
plot.py       swaths + county outline + report points -> PNG (Agg backend)
archive.py    one bucket listing -> one row per archive day (storm_date, file_count, bytes, has_12z)
candidates.py SPC WCM hail database -> Harris County days (FIPS 201); all_days adds the days after the WCM end from SPC daily CSVs -> ranked, joined with the index
parcels.py    HCAD Parcels.gdb -> allow-listed columns only, layer CRS -> one sjoin -> distinct hcad_num per size class and per ZIP
impact.py     the impact window and its grid: window(storm_date) is 12:00 UTC on D up to 12:00 UTC on D+2; steps(storm_date) is the 192 start times of 15 minutes; WINDOW, STEP, STEPS,
              and METRO_FIPS (the 8 metro county codes); the module imports only `county` and `pandas`; sbw, power, internet, publish, and runs import it
sbw.py        IEM storm-based warnings (WFO HGX; SV, TO, FF; significance W) for the impact window of a storm date -> allow-listed properties only ->
              GeoParquet at data/derived/warnings/warnings-<date>.parquet
power.py      EAGLE-I year stream (fetch_year, read_eaglei) -> metro rows at data/derived/eaglei/eaglei-<year>.parquet; build() reads those years for a storm date, else the ODIN day files ->
              derive() or derive_odin() -> customers out per metro county and 15-minute step (null where no source row, never 0) at data/derived/power/power-<date>.parquet;
              one file never mixes the two sources; MCC (2022 customers per county) is a constant; share_out() and share_bin() give the share out and its colour bin
odin.py       one ODIN snapshot (fetch, snapshot) summed per county and utility -> merge() into the UTC day file data/derived/odin/odin-<YYYY-MM-DD>.parquet, keyed by the 15-minute slot (slot_of); `api/odin.py` runs hourly, so an ODIN-sourced power file holds a value at one step in four;
              a failed fetch writes nothing; ODIN holds CenterPoint customers only in the metro
internet.py   IODA county signal (ping-slash24, one 10-minute point series per county) for the impact window (impact.py owns the window and the step grid) plus the 7 days before -> build() -> derive(): step value = median of the points in the step,
              baseline = median of the 7 days before the window (null under 504 of 1008 points), ratio = value / baseline, drop = 1 - ratio floored at 0 -> data/derived/internet/internet-<date>.parquet;
              null where no point, never 0; only 2022-03 to 2024-05 has a county signal, so an earlier or later date gets an all-null file
runs.py       the `--missing` rules and the run loop: window_closed(storm_date, now) is true once the impact window has closed; warnings_settled() and internet_settled() give the settled rules (GLOSSARY: Settled file),
              needs_power() gives the power rule; rows() is the row count of a Parquet file or None; UNREADABLE is the tuple of errors that a bad derived Parquet raises;
              run_dates(dates, build, errors=) returns a Tally (done, skipped, failed); NoSource sits outside every errors tuple and leaves the loop at once; the module imports no argparse and never imports `__main__`
score.py      swaths + nearby_reports -> per scored report, metre distance to each size class -> contingency table (hits, misses, false alarms, correct negatives) -> POD, FAR, CSI, HSS;
              scoring radius 5 km default, 20 km max; reports within radius + 1 km of the crop edge are excluded (scoring domain); unverifiable area = swath farther than the radius from every report;
              pool() sums counts and areas across days and recomputes the metrics; edge_m() is the signed metre distance to the crop edge
publish.py    swaths + nearby_reports + ZIP counts -> validated JSON with a receipt under site/data/storms/<date>/ (swath.geojson, reports.geojson,
              radius-free pairs.json with edge_m and per-class distances, zip-counts.json, warnings.geojson where a warnings file exists, power.json where a power file exists, and internet.json where an internet file holds a ratio and the run used --with-internet (docs/DECISIONS.md row 14))
              and the storms.json index; rescore(pairs, R) recomputes
              the contingency table in Python for any whole-km radius; dumps() refuses NaN, the forbidden word, and owner fields;
              also pipeline.json (runs newest first, cap 50, merged by run_time; archive summary per year or null; one sources row per source and product)
publish_run.py run(selected, dirs, with_internet=, now=) is the publish run: the files per storm date, then storms.json, then pipeline.json; per-date files whose content changes only in receipt.run_time keep their existing bytes; a partial run raises PartialPublish (CLI exit 3); Dirs holds the parcels, warnings, power, internet, and site directories;
               archive_summary, pipeline_doc, impact_layer, stale_files, and remove_stale sit beside it; the caller holds the publish lock
cloud.py      Supabase S3 synchronization (sync_down, sync_up with SHA-256 digest tracking, index-last public upload ordering, and mirror deletion) and cloud runners (nightly, odin_run, backfill, run_cloud, run_scheduled);
              run_scheduled runs one task with its tries, each in a new temporary root, inside net.time_limit(NET_LIMIT_S = 180 s), publish in nightly has at least PUBLISH_NET_S = 40 s, and the Supabase token request is outside that limit; the public key pattern keeps `live/` out of sync_down, sync_up, and the mirror delete; nightly and backfill return 3 when a step fails before a clean publish, mint a fresh S3 client before upload, sync state up on every exit code, and sync public up on publish exit 0 or 3; odin uploads only its own day keys
live.py       the live view: newest_key (today or the previous UTC day folder) -> the newest MESH_Max_1440min_00.50 key (the live window [T-24 h, T]) and MESH_Max_60min_00.50 key ->
              build_swath (mesh.decode + swath.build_swaths); window_reports, window_warnings, power_now fill the optional layers (ok: false on a failure);
              the network reads (six, or seven when a late MESH key needs an earlier SPC day) run in threads and share one deadline, SOURCE_WAIT_S = 25 s;
              bundle validates every part (`now` follows live.schema.json) and joins them into one JSON document; a MESH failure raises, so no document exists
web.py        the HTTP handlers of the files under api/: LiveHandler (GET /api/live, 502 on a failed build, no query string; a process keeps a good answer for LIVE_FRESH_S = 600 s and s-maxage is the rest of that time; for LIVE_RETRY_S = 30 s after a failed build it answers 502 with no new build) and TaskHandler (POST from the schedule trigger only, one run per process);
              api/live.py, api/nightly.py, and api/odin.py are thin files that set the handler class, because Vercel finds a function by its file
county.py     committed GeoJSON (package data): outline() and bbox() for Harris County; metro() and metro_bbox() for the 8 metro counties (the impact layers only)
files.py      write_atomic() and write_text_atomic(): <name>.<pid>.<thread id>.tmp sibling, fsync, then rename; owns SOURCE/PRODUCT/CONFIDENCE; stamps them as metadata;
              lock(path): one publish run at a time, pid in site/data/publish.lock; the holder refreshes the lock mtime with a heartbeat every HEARTBEAT_S and removes only a lock that holds its own pid;
              a lock is evicted on a dead PID or when no run refreshes it for STALE_LOCK_S, otherwise the run stops with exit 1; a hung run keeps the lock until it exits
paths.py      resolve_root() reads HAILPRINT_ROOT when set, else the repo root; ROOT, RAW_DIR, DERIVED_DIR, OUT_DIR, SITE_DATA_DIR hang from it
net.py        get(url, timeout): urllib GET, 3 tries, backoff 0.5 s then 1 s; retries 408, 429 (honouring numeric Retry-After up to 30 s), and 5xx; closes retried error bodies; an `https` request follows a redirect to `https` only; sends User-Agent `hailprint/<version> (+https://hailprint.tomnguyen.me)`;
              time_limit(seconds): inside the block no request and no socket read of a body starts past the limit (RuntimeError, not retried) and each socket timeout is at most the time left at the start of the request; a retry whose sleep reaches the limit raises that RuntimeError before the sleep; urlopen opens every request and _read_piece reads the body of every final response
__main__.py   argparse wiring, one function per command (every command body stays here; `cloud` calls `cloud.run_cloud`), printing, and the fixed paths under data/, out/, and site/data/; the `--missing` rules, the run loop, and the publish run sit in `runs` and `publish_run`;
              `power --missing` also builds an ODIN-sourced power file again when a value of EAGLE-I now lies in its window, or when the file is of an old gap rule (docs/DECISIONS.md rows 12, 22, and 23)
```

`site/` is the static site (Preact 10, Vite 8, TypeScript strict, MapLibre GL 6). Routes:
`/live`, `/storms/<date>/map|parcels|score|data` and `/storms/<date>/map/<step>`, `/scorecard/<table|grid|curve>`, `/try/<tune|point|compare|run>`, `/method/<data|storm-date|size-classes|scoring|limits|impacts>`, `/pipeline/<runs|archive|sources>`; `/` redirects
to `/live`. It reads `/api/live` on `/live`. It reads `storms.json` first from `VITE_DATA_BASE` (defaulting to `/data/` in local dev) and re-fetches `storms.json` on tab focus and hourly while visible, then reads the four per-date files, then `warnings.geojson`, `power.json`, and `internet.json` when the date has them,
each through a guard in `site/src/data/guard.ts`, and re-scores `pairs.json` in `site/src/rescore.ts` with the
same radius rule as `publish.rescore`. Every MapLibre import lives under `site/src/storms/map/`.
`site/README.md` holds the commands, the data path, the basemap step, and the Vercel fields.

The `<step>` in `/storms/<date>/map/<step>` is a number from 0 to 191. Step 0 starts at 12:00 UTC on D, and each step lasts 15 minutes.
`site/src/time/` holds the step math and the time slider. `site/src/impact/` holds the storm timeline.
In `site/src/impact/`, `fill-spec.ts` holds `FillSpec` and `binOf`, the one fill rule that `power.ts` and `internet.ts` share.
`series.ts` holds the pure series math. `timeline-chart.tsx` draws the chart, `timeline-tables.tsx` draws the number tables, and `timeline.tsx` joins them.
`site/src/data/constants.ts` holds the constants and date helper of the data layer (`METRO_FIPS`, `SIZE_CLASSES_MM`, `HARRIS_FIPS`, `METRO_COUNTIES`, `DATE`, `isValidCalendarDate`, `STEP_MINUTES`, `STEPS`). `site/src/data/` imports nothing above itself.
`site/src/geometry.ts` holds `containsPoint`, the point-in-polygon test, with no MapLibre import.
The warnings layer sits under `site/src/storms/map/`, and the layers control sits in `site/src/storms/layers-control.tsx`.
The browser reads `/api/live` on `/live` and never fetches NWS, ODIN, or IODA origins directly (`vercel.json` CSP `connect-src` restricts to `'self'` and Supabase).
`design.md` at the repo root is the locked design system: the tokens, the archetype of each area, and the layout rules.
Read it before a UI change.

Data paths hang from `paths.ROOT`, so a command writes under `ROOT / "data"` and `ROOT / "out"` from any
working directory. `data/`, `out/`, and `site/data/` are gitignored. No module holds a relative `Path("data...")`.

Conventions that span modules:

- **Every derived Parquet goes through `files.write_atomic`.** It is the one place that attaches
  the `source`, `product`, and `confidence` schema metadata. It takes a GeoDataFrame and an
  optional `metadata` dict; `swath.write_swaths` uses both. `test_outputs_clean` checks the keys
  on every Parquet under `data/derived/`. A new command that writes a table
  uses it; never call `to_parquet` directly. CSV has no metadata slot, so the candidate CSV names
  its source in README and in the `report_source` column (`wcm` or `spc-daily`).
- **Storm date = SPC convective day** (12Z D to 12Z D+1). The raster for storm date D lives in the
  D+1 folder with a `-120000` stamp. A CST report time minus 6 hours gives its storm date
  (`candidates.convective_day`).
- **Size classes** are the tuple `swath.SIZE_CLASSES_MM`; `parcels.COUNT_COLUMNS` and the swath
  file share `threshold_mm`, `threshold_in`, `label`.
- **CRS**: parcels arrive in EPSG:2278 (US survey feet) and `load_parcels` keeps that CRS. Use it
  for the parcel join and square-feet area. Reproject to EPSG:32615 before any metre distance, as
  `reports.nearby_reports` does. See `docs/solutions/geo/` (local only).
- **Report frames** carry `time, location, county, state, size_in, geometry`. `reports.BUFFER_KM`
  is the neighbourhood buffer. `candidates.all_days` caches each daily CSV older than
  `FRESH_DAYS` at `data/raw/spc/daily/<yymmdd>.csv`, and fetches it once more at an age in
  `SECOND_FETCH_DAYS` (the `.final` marker records that). `skipped-days.json` beside
  `candidate-days.csv` names the days whose CSV failed, and `publish` keeps the known report facts of those days only. `candidate-days.csv` columns are
  `storm_date, report_count, max_size_in, has_12z, report_source`.
- **Published files**: every file under `site/data/` goes through `publish.validate`, which checks the
  schema in `src/hailprint/schemas/`, then `publish.dumps`, which scans the text. The receipt copies
  `source` and `product` from the input Parquet metadata into `sources`, and carries the one
  confidence band
  `swath.CONFIDENCE`. `pairs.json` is radius-free: the browser and `publish.rescore` apply the
  radius rule (scored when `edge_m > R*1000 + EDGE_M`; forecast when `dist_m <= R*1000`) at read
  time, so `score` and `publish` agree at every whole km.
- **Scoring**: the sample unit is the scored report. A class is a forecast for a report when the swath
  lies within the scoring radius (distance 0 inside). `score` outputs (`pairs-<date>.parquet`,
  `scores-<date>.parquet` under `data/derived/scores/`) carry `radius_km` and `report_source`
  metadata. The pooled table sums counts across days and refuses mixed radii.
- **`shortcut:` comments** mark known limits and their upgrade condition (ponytail convention).
  Keep them when editing nearby code.

## Rules that never change

- Outputs say "radar-estimated hail size" with the confidence band `swath.CONFIDENCE`. The word
  "damage" (`swath.FORBIDDEN_WORD`) never appears in any output, title, column, or metadata.
- HCAD owner fields (`parcels.OWNER_FIELDS`) are dropped at load via the `parcels.ALLOWED`
  allow-list and never written. Do not widen the allow-list without a decision in
  `docs/DECISIONS.md`.
- Harris County only, HCAD footprints only (v1 scope, `docs/DECISIONS.md`). The scorer reads
  SPC reports within the 50 km buffer, so it sees reports from outside the county.
- GitHub Actions stay disabled on this repo. Scheduling runs on Vercel Schedules (`docs/DECISIONS.md` row 21).

## Documents

- `docs/plans/plan-vN.md` plans, newest first (v6 and v5 shipped, v4 week-1 plan); `docs/DECISIONS.md` adopted
  answers and standing constraints.
- `docs/reports/week-NN.md` per-week evidence reports; the week-1 prompt is the appendix of `docs/plans/plan-v4.md`.
- `docs/plans/consolidated-roadmap.md` the one ledger of every phase; `docs/plans/research.md` the research before v4;
  `docs/audits/` audits; `docs/design/` the design direction record and the UI evidence; `docs/README.md` the index.
- `docs/solutions/<category>/` learn-loop entries, local only and ignored by git. Read before debugging; the Parquet metadata,
  EPSG:2278 feet, and Windows file-write lessons live there.
- `.scratch/<feature>/` holds specs and tickets for pipeline runs (gitignored).
