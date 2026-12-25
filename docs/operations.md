# Operations

This guide covers the app functions on Vercel, the Supabase Storage buckets, and the environment variables.

## App functions

The Vercel project holds the site and the server code. Each file under `api/` is one function.

| Function | Start | Limit | Tries | What it does |
|---|---|---|---|---|
| `api/live.py` | `GET /api/live` | 60 s | 1 | Builds the live view. It writes nothing and reads no storage variable. |
| `api/nightly.py` | Vercel Schedules, `0 15 * * *` UTC | 300 s | 2, 20 seconds apart | Runs `cloud nightly`. |
| `api/odin.py` | Vercel Schedules, `0 * * * *` UTC | 300 s | 3, 20 seconds apart | Runs `cloud odin`. |

The free plan starts a scheduled run up to 15 minutes after its time.

`GET /api/live` answers one JSON object with `now`, `swath`, `reports`, and `warnings`. The `Cache-Control` header tells the CDN to keep a good answer for 10 minutes. For 10 minutes more, the CDN serves the old answer and builds the next one. After that, a request waits for a new build. When the build fails, the CDN can serve the last good answer for 1 day. A query string gets 400. A MESH failure gets 502, and for the next 30 s the process answers 502 with no new build. An SPC, IEM, or ODIN failure gets 200 with `ok: false` on that source.

One process also keeps a good answer for 10 minutes, because a request can skip the CDN cache. The CDN time of that answer is the rest of the 10 minutes. The reads (the two MESH files, the SPC daily files of the two convective days, warnings, ODIN) share 25 s. A hanging optional source then fails alone, and a hanging 24-hour MESH file gives the 502 answer.

The two other functions have only the schedule trigger, so they have no public URL. A public request for `/api/nightly` or `/api/odin` gets the site page and starts no run. Each try uses a new empty folder. Exit 0 and exit 3 end the run with status 200, and exit 3 reads `"partial": true`. Status 500 means that the last try failed, or that a storage variable is missing. A missing variable stops the run before the first try, and the log names it. In one process, a second request gets 409 while a run works. A request without the schedule header gets 400, and a body over 64 KiB gets 413.

The network reads of a scheduled run stop after 180 s, so that publish and upload still run. All tries share that time. In `nightly`, publish has at least 40 s, because it reads the newest SPC files again. The limit does not cover the S3 transfers or the Supabase token request.

`hailprint cloud` (`src/hailprint/cloud.py`) synchronizes state and public files with Supabase Storage over the S3 protocol and runs the CLI steps.

`cloud nightly`:

1. Downloads `raw/spc/` and `derived/` from `HAILPRINT_STATE_BUCKET` and all published files from `HAILPRINT_PUBLIC_BUCKET`.
2. Runs `index` and `candidates --missing --top $MAX_INGEST` (default `5`). A failed `index` or `candidates` step stops the run at once: the run uploads the state files and returns that exit code, and it runs no `publish`. A `candidates` exit 3 is not such a failure: a day whose SPC file failed is left out, and the run goes on.
3. Runs `ingest` for each missing candidate day (and `parcels` when `data/raw/hcad/extracted/Parcels.gdb` exists). A failed ingest logs one line and skips to the next date.
4. Runs `score`, `warnings --missing`, `power --missing`, and `internet --missing`. A failed score or layer step logs `<step> failed; publish goes on`. A `candidates` exit 3, or a failed ingest, parcels, score, or layer step, makes the run return 3 when `publish` exits 0.
5. Runs `publish` (adding `--with-internet` only when `PUBLISH_INTERNET=1`, per `docs/DECISIONS.md` row 14). Per-date files whose content changes only in `receipt.run_time` keep their existing bytes on disk, so unchanged files are not re-uploaded. A `publish` that fails some dates and builds at least one exits 3 (`PartialPublish`); the run still runs step 6 and then returns 3. Any other non-zero `publish` exit wins over a failed step, uploads the state files, and uploads no public file.
6. Mints a fresh S3 client (when that fails, it logs one line and keeps the first client), uploads changed state files for every exit code (excluding `derived/odin/`) to `HAILPRINT_STATE_BUCKET`, and then, on exit 0 or 3 only, uploads changed per-date files to `HAILPRINT_PUBLIC_BUCKET` before `storms.json` and `pipeline.json` with `Cache-Control: max-age=60` and deletes stale remote public objects last.

`cloud odin`:

1. Downloads the ODIN file of today and of the next UTC day (`derived/odin/odin-<YYYY-MM-DD>.parquet`) when they are present.
2. Runs `odin` to add one snapshot to the file under its 15-minute slot. A second run in the same slot replaces the rows of each county that has a count. The schedule runs hourly, so an ODIN-sourced power file is null at three steps of each hour.
3. Uploads only the slot, post-slot, and next-day ODIN keys. `nightly` never uploads `derived/odin/`, so the two schedules never race.

In the public bucket, `nightly` and `backfill` read, write, and delete only the published file names, so they leave `live/` alone.

Outbound HTTP requests in `hailprint.net` send `User-Agent: hailprint/<version> (+https://hailprint.tomnguyen.me)` and retry HTTP 408, 429 (honouring numeric `Retry-After` up to 30 s), and 5xx. When the time limit of a run leaves no time for the sleep, the request fails with a `RuntimeError` before the sleep.

## By hand

Run these commands on a machine that holds the storage variables.

### Backfill

`backfill` uploads the files of its root folder. Set `HAILPRINT_ROOT` to a new empty folder first, so that no old local file goes up. `backfill` and `nightly` refuse a root folder that holds `.git`, so neither runs in a checkout. Nothing locks `backfill` against `nightly`. Start `backfill` after 15:20 UTC, and make sure that it ends before the next 15:00 UTC.

```bash
uv run hailprint cloud backfill
```

`cloud backfill`:

1. Downloads state and public buckets.
2. Runs `warnings --missing`, `eaglei` for any of `2020`, `2021`, `2022`, `2023`, `2024`, `2025` not yet in `derived/eaglei/`, `power --missing`, `internet --missing`, and `publish` (adding `--with-internet` only when `PUBLISH_INTERNET=1`). A failed `warnings`, `eaglei`, `power`, or `internet` step logs `<step> failed; publish goes on`. A failed step makes the run return 3 when `publish` exits 0.
3. Mints a fresh S3 client and uploads changed state files for every exit code. It uploads changed public files only on `publish` exit 0 or 3.

### Parcel counts for a new date

The nightly run cannot count parcels, because the HCAD file stays off the cloud. This machine also needs the HCAD geodatabase.

```bash
uv run hailprint ingest <storm-date>
uv run hailprint parcels <storm-date>
uv run hailprint cloud parcels <storm-date>
```

The last command uploads the two parcel files of each date to the state bucket. The next nightly run publishes the counts when the cloud already has the swath of that date. If it has none, the counts wait until a nightly run ingests the date.

Use the commit of the nightly run that ingested the date, because the counts come from the local swath. `commit` in the oldest run entry of `pipeline.json` that lists the date in `storm_dates` names it. The file keeps 50 runs. When no entry lists the date, or the oldest entry of the file already lists it, the commit is not certain. Then compare the local swath with the published `swath.geojson` before the upload. The command fails when a symlink in the path keeps a file out of the upload.

## Deploy

One merge to `main` deploys the site and the functions. There is no second deploy step.

`commit` in `/api/live` (under `now`) names the build of the live function. `commit` in a run entry of `pipeline.json` names the build that published it. A run by hand writes no `commit`.

Vercel Instant Rollback returns the site, the functions, and the schedules of the older deployment. The free plan can roll back only to the previous deployment. After a rollback, a merge to `main` does not go live until you promote a deployment.

A rollback restores the code, not the public bucket. Code from before PR 69 refuses an ODIN `power.json` with an empty `utilities` list, and its `publish` can stop on that file. After such a rollback, correct the fault with a new merge before the next `nightly`.

A rollback to a deployment from before the app functions removes the two schedules. That older site reads the `live/` files of the public bucket, which only the old jobs write. Start their schedules again after such a rollback. After the Trigger.dev project is gone, do not roll back that far: correct the fault with a new merge.

## Check a run

```bash
npx vercel@latest schedules list
npx vercel@latest schedules invoke odin
npx vercel@latest logs
```

`schedules invoke` starts a real run at once. An old Vercel CLI has no `schedules` command, so use `npx vercel@latest`. Do not use `vercel curl` on a protected preview, because it creates a bypass secret on the project.

## Failed steps

- A malformed SPC daily file leaves its day out of the ranking. `candidates` prints the date and exits 3, and `nightly` still publishes.
- `nightly` records each date whose ingest failed in `derived/index/ingest-failures.json`. A recorded date ranks after the dates without a failure.
- A cached SPC day is fetched once more at an age of 30 to 59 days. The marker `raw/spc/daily/<yymmdd>.final` records it. One run does at most 8 of these fetches. The log names each day that SPC changed.
- A 404 day older than 3 days gets a marker (`raw/spc/daily/<yymmdd>.404`) once a later day has a file. The marker stops the request for 7 days.
- Each cloud step prints its name, seconds, and exit code to the Vercel function log. Read these lines before a change to the run time.
- Vercel does not repeat a failed schedule run. The next run is at the next scheduled time.
- The repository sends no alert. The site shows a notice when `storms.json` is older than 36 hours.

## Limits

- A scheduled run stops at 300 s. All its tries share that time.
- The free plan includes 4 CPU hours a month. Over a limit, Vercel can pause the feature for up to 30 days.
- The Python bundle needs the large functions beta of Vercel.
- `uv.lock` comes from a Windows machine, so `pyproject.toml` names `eccodeslib` for Linux. Without it, the function finds no ecCodes library.
- The cloud holds no HCAD geodatabase, so a storm date that `nightly` ingests gets no ZIP counts and no parcel total until the parcel upload above.

## Environment variables

The variables live in the Vercel project. Never commit a value to the repository. A change takes effect at the next deployment.

Only the owner can enter `SUPABASE_S3_ACCESS_KEY_ID`, `SUPABASE_S3_SECRET_ACCESS_KEY`, and `SUPABASE_S3_REGION`. The two keys are secrets.

- `SUPABASE_S3_ENDPOINT`: Supabase Storage S3 endpoint URL.
- `SUPABASE_S3_REGION`: Supabase region string.
- `SUPABASE_S3_ACCESS_KEY_ID`: S3 access key ID (or `project_ref:email:password` for user-token exchange).
- `SUPABASE_S3_SECRET_ACCESS_KEY`: S3 secret access key (or the project `anon_key` when `SUPABASE_S3_ACCESS_KEY_ID` uses `project_ref:email:password`).
- `HAILPRINT_STATE_BUCKET`: private state bucket name.
- `HAILPRINT_PUBLIC_BUCKET`: public-read bucket name.

> ⚠️ UNVERIFIED: the deployed bucket names are `hailprint-state` and `hailprint-public`. The code reads both names from the environment and holds no default; only `tests/test_cloud.py` uses these names.
- `MAX_INGEST`: maximum missing candidate days per nightly run (default `5`).
- `PUBLISH_INTERNET`: set to `1` to pass `--with-internet` during publish.
- `VERCEL_SUPPORT_LARGE_FUNCTIONS`: set to `1`. The build needs it.
- `HAILPRINT_ROOT`: optional working directory override for `data/`, `out/`, and `site/data/` on a local machine. A scheduled run ignores it.

First setup, in this order:

1. Set the variables in the Vercel project.
2. Pause the old schedules (see [Change from Trigger.dev](#change-from-triggerdev)).
3. Merge to `main`, or redeploy production.
4. Run `schedules invoke odin`, then `schedules invoke nightly`, and read the logs.

## Change from Trigger.dev

Follow the first setup above. Two jobs that write the same files at the same time can lose data, so pause the Trigger.dev `odin` and `nightly` schedules just before the deployment. A pause does not end a run in progress, and an old `nightly` run can take 1 hour. So wait until the run list of Trigger.dev shows no active run. Pause after the `odin` run of the hour, and run `odin` on Vercel before the next hour. Then no hour is lost. When a run fails on Vercel, remove the variables, redeploy, and start the old schedules (version `20261223.1`) again. When both runs pass, the owner deletes the Trigger.dev project. A later change removes the `live/` objects of the public bucket, the local `.trigger/` folder, and its `.gitignore` line.
