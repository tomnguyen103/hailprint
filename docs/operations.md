# Operations

This guide covers the Trigger.dev tasks, the Supabase Storage buckets, and the environment variables.

## Cloud tasks

`hailprint cloud` (`src/hailprint/cloud.py`) synchronizes state and public files with Supabase Storage over the S3 protocol and runs the CLI steps:

- `hailprint cloud nightly` (`trigger/nightly.ts`, cron `30 13 * * *` UTC on `medium-1x`, queue `pipeline` with concurrency 1):
  1. Downloads `raw/spc/` and `derived/` from `HAILPRINT_STATE_BUCKET` and all published files from `HAILPRINT_PUBLIC_BUCKET`.
  2. Runs `index` and `candidates --missing --top $MAX_INGEST` (default `5`). A failed `index` or `candidates` step stops the run at once: the task uploads the state files and returns that exit code, and it runs no `publish`. A `candidates` exit 3 is not such a failure: a day whose SPC file failed is left out, and the run goes on.
  3. Runs `ingest` for each missing candidate day (and `parcels` when `data/raw/hcad/extracted/Parcels.gdb` exists). A failed ingest logs one line and skips to the next date.
  4. Runs `score`, `warnings --missing`, `power --missing`, and `internet --missing`. A failed score or layer step logs `<step> failed; publish goes on`. A `candidates` exit 3, or a failed ingest, parcels, score, or layer step, makes the task return 3 when `publish` exits 0.
  5. Runs `publish` (adding `--with-internet` only when `PUBLISH_INTERNET=1`, per `docs/DECISIONS.md` row 14). Per-date files whose content changes only in `receipt.run_time` keep their existing bytes on disk, so unchanged files are not re-uploaded. A `publish` that fails some dates and builds at least one exits 3 (`PartialPublish`); the task still runs step 6 and then returns 3. Any other non-zero `publish` exit wins over a failed step, uploads the state files, and uploads no public file.
  6. Mints a fresh S3 client, uploads changed state files for every exit code (excluding `derived/odin/`) to `HAILPRINT_STATE_BUCKET`, and then, on exit 0 or 3 only, uploads changed per-date files to `HAILPRINT_PUBLIC_BUCKET` before `storms.json` and `pipeline.json` with `Cache-Control: max-age=60` and deletes stale remote public objects last.
- `hailprint cloud odin` (`trigger/odin.ts`, cron `0 * * * *` UTC on `small-1x`, queue `odin` with concurrency 1):
  1. Downloads the ODIN file of today and of the next UTC day (`derived/odin/odin-<YYYY-MM-DD>.parquet`) when they are present. The command takes `odin.lock`, so two runs never write one day file together.
  2. Runs `odin` to add one snapshot to the file under its 15-minute slot. The cron runs hourly, so the file holds one slot per hour. An ODIN-sourced power file is null at the other three steps of each hour.
  3. Uploads only the slot, post-slot, and next-day ODIN keys. Because `nightly` never uploads `derived/odin/`, the two schedules never race.
- `hailprint cloud backfill` (`trigger/backfill.ts`, on-demand task on `medium-1x`, queue `pipeline` with concurrency 1, so it never runs while `nightly` runs):
  1. Downloads state and public buckets.
  2. Runs `warnings --missing`, `eaglei` for any of `2020`, `2021`, `2022`, `2023`, `2024`, `2025` not yet in `derived/eaglei/`, `power --missing`, `internet --missing`, and `publish` (adding `--with-internet` only when `PUBLISH_INTERNET=1`). A failed `warnings`, `eaglei`, `power`, or `internet` step logs `<step> failed; publish goes on`. A failed step makes the task return 3 when `publish` exits 0.
  3. Mints a fresh S3 client and uploads changed state files for every exit code. It uploads changed public files only on `publish` exit 0 or 3.
- `hailprint cloud live` (`trigger/live.ts`, cron `*/10 * * * *` UTC on `small-2x`, queue `live` with concurrency 1):
  1. Downloads only the `live/` keys from `HAILPRINT_PUBLIC_BUCKET`. It reads no state file.
  2. Runs `live`. The command takes `data/derived/live.lock` and writes `site/data/live/swath.geojson`, `reports.geojson`, `warnings.geojson`, and then `now.json`.
  3. Uploads the changed `live/` keys with `Cache-Control: max-age=60`, and `live/now.json` last. A failed `live` run uploads nothing and returns 1, so the old public files stay and the site marks them stale.
- The on-demand `hello` task (`trigger/hello.ts`, `small-1x`) checks the Python native extensions (boto3, eccodes, pyogrio, rasterio) and the Supabase S3 environment variables.
- `nightly` and `backfill` exclude `live/` from the public download, the upload, and the mirror delete. The `live` task never touches `storms/`, `storms.json`, or `pipeline.json`. The tasks never delete or overwrite a key of the other.
- Outbound HTTP requests in `hailprint.net` send `User-Agent: hailprint/<version> (+https://hailprint.tomnguyen.me)` and retry HTTP 408, 429 (honouring numeric `Retry-After` up to 30 s), and 5xx.

## Deploy

A merge to `main` deploys the site on Vercel. It does not deploy the pipeline. The Trigger.dev tasks run the code of the last `trigger.dev deploy`, so deploy after each merge that changes `src/`, `trigger/`, `trigger.config.ts`, `package.json`, `package-lock.json`, `pyproject.toml`, or `requirements.txt`:

```bash
npx trigger.dev deploy
```

Each run entry of `pipeline.json` and each `live/now.json` holds `commit`, the git commit that the deploy built. A `-dirty` suffix means that one of these paths had uncommitted changes at the deploy. Compare `commit` with `main` to find an old deploy. The live task runs every 10 minutes, so `live/now.json` shows a new deploy first.

Merge the site before the deploy, because an older browser guard ignores `commit` but an older pipeline rejects a `pipeline.json` that holds it. To roll back past the commit stamp:

1. Pause the `pipeline` queue in the Trigger.dev dashboard, and wait until no `nightly` or `backfill` run is active. A run that ends later writes the stamp again.
2. Remove the `commit` keys from the public `pipeline.json`.
3. Run `npx trigger.dev promote <version>`.
4. Resume the queue.

## Parcel counts for a new date

The nightly run cannot count parcels, because the HCAD file stays off the cloud. Run these commands on a machine that holds the HCAD geodatabase and the storage variables:

```bash
uv run hailprint ingest <storm-date>
uv run hailprint parcels <storm-date>
uv run hailprint cloud parcels <storm-date>
```

The last command uploads the two parcel files of each date to the state bucket. The next nightly run publishes the counts when the cloud already has the swath of that date. If it has none, the counts wait until a nightly run ingests the date.

Use the commit that the cloud runs (`commit` in `live/now.json`), because the counts come from the local swath. The command fails when a symlink in the path keeps a file out of the upload.

## Failed steps

- A malformed SPC daily file leaves its day out of the ranking. `candidates` prints the date and exits 3, and `nightly` still publishes.
- `nightly` records each date whose ingest failed in `derived/index/ingest-failures.json`. A recorded date ranks after the dates without a failure.
- A 404 day older than 3 days gets a marker (`raw/spc/daily/<yymmdd>.404`) once a later day has a file. The marker stops the request for 7 days.
- Each cloud step prints its name, seconds, and exit code to the task log. Read these lines before a change to the run time.
- The repository sends no alert. Turn on failure alerts for the project in the Trigger.dev dashboard. The site shows a notice when `storms.json` is older than 36 hours.

## Limits

- The cloud holds no HCAD geodatabase, so a storm date that `nightly` ingests gets no ZIP counts and no parcel total until the upload above.

## Environment variables

Configure these variables in the Trigger.dev environment. Never commit a value to the repository. The deploy copies no variable from the local machine, so the Trigger.dev dashboard is the one place that holds the values.

- `SUPABASE_S3_ENDPOINT`: Supabase Storage S3 endpoint URL.
- `SUPABASE_S3_REGION`: Supabase region string.
- `SUPABASE_S3_ACCESS_KEY_ID`: S3 access key ID (or `project_ref:email:password` for user-token exchange).
- `SUPABASE_S3_SECRET_ACCESS_KEY`: S3 secret access key (or the project `anon_key` when `SUPABASE_S3_ACCESS_KEY_ID` uses `project_ref:email:password`).
- `HAILPRINT_STATE_BUCKET`: private state bucket name.
- `HAILPRINT_PUBLIC_BUCKET`: public-read bucket name.

> ⚠️ UNVERIFIED: the deployed bucket names are `hailprint-state` and `hailprint-public`. The code reads both names from the environment and holds no default; only `tests/test_cloud.py` uses these names.
- `MAX_INGEST`: maximum missing candidate days per nightly run (default `5`).
- `PUBLISH_INTERNET`: set to `1` to pass `--with-internet` during publish.
- `HAILPRINT_ROOT`: optional working directory override for `data/`, `out/`, and `site/data/`.
