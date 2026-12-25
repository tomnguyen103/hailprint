<div align="center">

# Hailprint

An open hail-exposure map for Harris County that grades itself against NOAA storm reports.

![Python](https://img.shields.io/badge/python-3.12-4c6a8a?style=flat) ![TypeScript](https://img.shields.io/badge/typescript-7.0-4c6a8a?style=flat) ![Preact](https://img.shields.io/badge/preact-10-4c6a8a?style=flat) ![MapLibre GL](https://img.shields.io/badge/maplibre_gl-6-4c6a8a?style=flat) ![Version](https://img.shields.io/badge/version-0.1.0-4c6a8a?style=flat)

![Screenshot](docs/assets/screenshot.png)

</div>

Hailprint draws the MRMS MESH hail swath for each storm date over Harris County, Texas. It counts the HCAD parcels inside each size class and scores the swath against SPC hail reports at every whole-km radius. Every hail size on the site is a radar-estimated hail size with a confidence band: the published skill ceiling is an HSS of about 0.38 at 30 mm. The impact layers (warnings, power, internet) show their own sources and make no claim about a cause.

Site: https://hailprint.tomnguyen.me

## Features

- **Live**: the rolling 24-hour Harris County view with the current MESH swath, SPC hail reports, HGX warnings, and ODIN power. The run time carries the one freshness state: fresh, aging (20 min), or stale (60 min). Each source row shows its fetch age and `ok` or `error`. The page re-polls every 2 minutes.
- **Storms**: one workspace per storm date, with case-study shortcuts. The map draws seven nested size classes (0.75 to 2.50 in) and the SPC report points on a bundled metro basemap. A map click opens an inspector with the size class at that point and the nearest report.
- **Impact layers**: NWS warning polygons and a county fill of power out or internet reachability over the 8 metro counties. A time slider steps through the 48-hour impact window in 15-minute steps, and a storm timeline jumps to the first warning, first report, peak power out, and internet trough.
- **Parcels**: the parcel count per size class and per ZIP code, from HCAD footprints with the owner fields dropped at load.
- **Score**: the contingency table (hits, misses, false alarms, correct negatives) with POD, FAR, CSI, and HSS. A slider re-scores in the browser at any radius from 0 to 20 km.
- **Scorecard**: the pooled table over every published storm date, as a table, a 2 by 2 grid, and a threshold curve with the literature HSS line.
- **Try it**: tune the radius, check one point against every storm date, swipe-compare two storm dates, and copy the commands that rebuild one date.
- **Method**: six short pages on the data, the storm date, the size classes, the scoring, the limits, and the impacts.
- **Pipeline**: the run log, the archive coverage per year, and the data sources.
- **Receipts**: every number opens a chip with its source, product, file, run time, and confidence band.
- **Shell**: a Ctrl+K search across storm dates, counties, tools, and method pages, a light and dark theme, and deep links for every view.

## How it works

| Step | Command | Output |
|---|---|---|
| Archive index | `hailprint index` | One row per MESH archive day from one S3 bucket listing |
| Candidate days | `hailprint candidates` | Harris County hail days from the SPC WCM database and daily CSVs, ranked |
| Swath | `hailprint ingest` | The 12Z daily max cropped to the county, dissolved into one polygon per size class |
| Parcels | `hailprint parcels` | Distinct parcel counts per size class and per ZIP |
| Score | `hailprint score` | Per-report distances and the contingency table for each storm date |
| Warnings | `hailprint warnings` | NWS severe thunderstorm, tornado, and flash flood warning polygons for each storm date |
| EAGLE-I | `hailprint eaglei` | One Parquet per year of county power outages, from the ORNL EAGLE-I download |
| Power | `hailprint power` | Customers out and share out per metro county and 15-minute step, for each storm date |
| ODIN | `hailprint odin` | One snapshot of the open ODIN incidents per run, keyed by its 15-minute slot and added to the file of the UTC day. The schedule runs hourly |
| Internet | `hailprint internet` | Internet reachability per metro county and 15-minute step, from the IODA signal, for each storm date |
| Publish | `hailprint publish` | Validated JSON under `site/data/`, each file with a receipt; `--with-internet` adds `internet.json` |
| Cloud sync | `hailprint cloud` | Syncs state and public files with Supabase Storage and runs `nightly`, `odin`, `backfill`, or `parcels` |
| Live | `GET /api/live` | The live view on request: the rolling 24 h radar-estimated hail size over the Harris bbox, the SPC reports, the HGX warnings, and the ODIN power |

Vercel builds the site and the functions under `api/` from git. Vercel Schedules runs `hailprint cloud nightly` at 15:00 UTC and `hailprint cloud odin` every hour, and `hailprint cloud backfill` runs by hand, with `HAILPRINT_ROOT` set to a new empty folder. Published files upload to the public Supabase Storage bucket.

## Documentation

- [Getting started](docs/getting-started.md): requirements, install, data sources, commands, and checks.
- [Operations](docs/operations.md): app functions, Supabase Storage buckets, and environment variables.
- [Site](site/README.md): routes, data path, basemap, and dev harness.
- [Glossary](GLOSSARY.md) and [decisions](docs/DECISIONS.md).
- [Roadmap](docs/plans/consolidated-roadmap.md): every phase with its plan, pull requests, and status.
- [Documentation index](docs/README.md): plans, research, design records, and audits.

Weekly reports: [01](docs/reports/week-01.md) · [02](docs/reports/week-02.md) · [03](docs/reports/week-03.md) · [04](docs/reports/week-04.md) · [05](docs/reports/week-05.md) · [06](docs/reports/week-06.md) · [07](docs/reports/week-07.md) · [08](docs/reports/week-08.md)

## Ground rules

- Outputs say "radar-estimated hail size" with a confidence band. They make no claim about what the hail did to a property.
- No homeowner names, mailing addresses, or contact data. Owner fields are stripped from HCAD parcels at load.
- Harris County only, HCAD footprints only, in v1.
- No secrets in the repo. The docs name each variable, never its value.
