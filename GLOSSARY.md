# Glossary

Domain terms for Hailprint. Code, tests, docs, commits, and chat use these names.

| Term | Meaning |
|---|---|
| MESH | Maximum Estimated Size of Hail. The MRMS radar product that estimates hail diameter in millimetres per grid cell. |
| MRMS | Multi-Radar Multi-Sensor. The NOAA system that publishes MESH on a 0.01 degree CONUS grid every 2 minutes. |
| Daily max | The one `MESH_Max_1440min_00.50` file stamped D+1 12:00 UTC. It holds the cell-wise maximum over the SPC convective day D. One raster per storm date. |
| Storm date | The SPC convective day of a daily max. Named `YYYY-MM-DD` in files and `storm_date` in tables. |
| Convective day | The SPC day D: 12:00 UTC on D to 12:00 UTC on D+1. A CST report time minus 6 hours gives its date. |
| 12Z file | The MESH file stamped `-120000` in the folder D+1. The only file `ingest` reads for storm date D. |
| Archive index | One row per MESH archive day: `storm_date`, `file_count`, `bytes`, `has_12z`. Built by `hailprint index` from one bucket listing. |
| Candidate day | One storm date in the archive era with at least one Harris County, TX hail report in the WCM database or the daily-CSV fill, ranked by report count then max size. |
| Parcel count | The number of distinct `hcad_num` values whose parcel intersects one size class. One row per class per storm date. |
| WCM database | The SPC Warning Coordination Meteorologist hail file `1955-2025_hail.csv.zip`: the quality-controlled record of hail reports with county FIPS in `f1..f4`. |
| Sentinel | A negative MRMS cell value that is not a size: `-3` means no radar coverage, `-1` means no data. `-1` is masked before any arithmetic; a `-3` cell in the Harris crop stops the decode. |
| Harris bbox | The bounds of the Harris County outline padded by 0.05 degree. Every raster is cropped to it. |
| County outline | The Harris County polygon, GEOID `48201`, from the Census cartographic boundary file `cb_2024_us_county_500k`. |
| Metro counties | Harris and its seven neighbours: Fort Bend, Montgomery, Brazoria, Galveston, Waller, Liberty, and Chambers. The scope of the impact layers only. Hail, scoring, and parcels stay Harris only (`docs/DECISIONS.md` row 11). |
| Metro outlines | The 8 county polygons of the metro counties, from `cb_2024_us_county_500k`. `county.metro()` returns them. `County outline` keeps its meaning: the Harris polygon. |
| Size class | One hail-size threshold in millimetres: 19.05, 25.4, 31.75, 38.1, 44.45, 50.8, 63.5 (0.75 to 2.5 inch). |
| Swath | The dissolved polygon of every cell whose daily max is at or above one size class. Classes nest. |
| Swath file | One GeoParquet per storm date, one row per size class, with the confidence metadata. |
| Radar-estimated hail size | The only phrase that describes a swath or a parcel value. Never "damaged" or "damage". |
| Confidence band | The literature skill note attached to every output: HSS about 0.38 at 30 mm against dense ground truth (Ortega 2018). |
| SPC report | One row of the SPC preliminary hail CSV for a day: time, size in hundredths of an inch, location, county, state, lat, lon. |
| Parcel | One HCAD parcel polygon in EPSG:2278 keyed by the 13-digit `hcad_num`. |
| Owner fields | HCAD columns that identify or reach a person: `CurrOwner`, `mail_addr_1`, `mail_addr_2`, `mail_city`, `mail_state`, `mail_zip`, `LocAddr`, `LocNum`, `LocName`. Dropped at load, never written. |
| Parcel allow-list | The HCAD columns that survive load: `HCAD_NUM_1`, `LOWPARCELID`, `zip`, `city`, `yr_impr`, `StatedArea`, `Stacked`, geometry. |
| Neighbourhood buffer | The 50 km distance (`reports.BUFFER_KM`) around the county outline. `nearby_reports` keeps the SPC reports inside it, by distance only. `harris_reports` keeps the reports named Harris, TX, by name only. Measured in EPSG:32615 metres. |
| WCM end | The last convective day in the WCM database. Storm dates after it have no WCM row. |
| Daily-CSV fill | The Harris County, TX report count for a storm date after the WCM end, taken from the SPC preliminary daily CSV. `report_source` reads `spc-daily`; a WCM row reads `wcm`. SPC may still change a day under four days old, so such a count is preliminary. |
| Scored report | An SPC report that `score_day` keeps: the report point lies inside the scoring domain, the crop shrunk by the scoring radius and one cell. Reports outside it count as excluded. |
| Scoring radius | The distance in km (`score.DEFAULT_RADIUS_KM` = 5, at most `score.MAX_RADIUS_KM` = 20) within which a swath counts as a forecast for a report. Not the neighbourhood buffer. |
| Scoring domain | The Harris bbox shrunk by the scoring radius plus one cell (`score.EDGE_M`). The swath is only known inside the bbox, so a report near its edge is not scored. |
| Contingency table | For one size class and one scoring radius: hits, misses, false alarms, and correct negatives over the scored reports. POD, FAR, CSI, and HSS come from it. |
| Unverifiable area | The part of a swath class, in km2, farther than the scoring radius from every SPC report. No report could confirm or deny hail there. |
| Published file | One JSON or GeoJSON file under `site/data/` that `hailprint publish` writes for the site: `swath.geojson`, `reports.geojson`, `pairs.json`, `zip-counts.json`, `warnings.geojson` (only where `warnings` ran and the file reads), `power.json` (only where `power` ran and the file reads), and `internet.json` (only where `internet` ran, the file reads, and `publish` used `--with-internet`) per storm date, and the `storms.json` index. Each validates against its schema in `src/hailprint/schemas/` and carries a receipt. |
| Settled file | A derived file that `--missing` skips because it needs no new fetch. A warnings file is settled when it holds a row, or holds none for a date older than `candidates.FRESH_DAYS`. An internet file is settled when every metro county holds a ratio, or its date is older than `candidates.FRESH_DAYS`. An absent or unreadable file is not settled. A power file follows its own rule, `runs.needs_power`. |
| Stale file | An existing ZIP count, warnings, power, or internet file of a date that the run published and did not write. A run without `--with-internet` also adds every `internet.json`. `publish` removes each stale file after it writes `storms.json`, and the index lists it as null. |
| Receipt | The provenance block of a published file: `storm_date`, `sources` (each with `source`, `product`, and `file`), the one confidence band `swath.CONFIDENCE`, `run_time` (one UTC second per run), and `package_version`. `run_time` is the run that last changed the file content: a run that rebuilds a per-date file with the same content keeps the old bytes. |
| Live view | The `/live` area and the landing page of `/`: the live swath, the SPC reports and HGX warnings of the live window, the ODIN customers out now, and the valid time and fetch age of every source. A quiet sky is a stated finding, with a link to the newest storm date. |
| Live window | The closed interval [T - 24 h, T], where T is the valid time of the newest `MESH_Max_1440min_00.50` key. The live swath and reports use it; live warnings span `window.start` through `run_time` so active warnings after T appear. Its storm date is the SPC convective day that holds T (an end at 12Z belongs to the day before). |
| Live document | The one JSON object that `GET /api/live` answers: `now`, `swath`, `reports`, and `warnings`. `live.bundle` validates each part against its schema. No file and no bucket holds it. |
| Freshness | The age state of the live view on the site, from `now.run_time`: fresh under 20 min, aging from 20 to 59 min, stale at 60 min or more. A negative age counts as 0. The data stays visible in every state. |
| Edge distance | `edge_m`: the signed metre distance from a report point to the swath crop edge, positive inside the Harris bbox and negative outside. A report is scored at radius R when `edge_m > R*1000 + score.EDGE_M`. Stored per report in `pairs.json`, so the browser re-scores at any whole-kilometre radius. |
| Spike | The week-1 run, replaced by `ingest` in week 2. Its evidence stays in `docs/reports/week-01.md`. |
| Scope sidebar | The Storms page tree: storm dates grouped by year, newest first, each in two lines (date and report-count badge on row 1, one chip per impact layer on row 2). A 240 px pane at 1280 px and up, a horizontal scope bar above the main column from 768 to 1279 px, a sheet below 768 px. |
| Storm stamp | The header block of one storm date: the date in mono, the 24-cell 12Z-to-12Z bar with one cell per hour and a filled cell for each hour with a report, the report count, and the max size. |
| Size ruler | The hail-size legend: seven circles at true relative diameter, 0.75 to 2.50 in, each with its object name (penny, quarter, half dollar, walnut, golf ball, hen egg, tennis ball). Also the track of the radius and threshold sliders. |
| Contingency grid | The 2 by 2 block for one size class: hit, miss, false alarm, and correct negatives, each cell sized by its count. |
| Receipt chip | The mono chip after a number on the site. It opens a drawer with the receipt of the published file that holds the number: source, product, file, run time, and confidence band. |
| Caveat line | The footer text on every page, exact: "Radar-estimated hail size. Literature skill: HSS about 0.38 at 30 mm." |
| Inspector | The Storms drawer that opens on a map click: the point, the largest size class that covers it (or the nearest swath distance), the nearest report, active and storm-wide warning polygons with step jump, the picked county power peak and internet trough with step jump, Pin/Unpin controls, and one receipt chip. Docked beside the map at 1280 px and up, docked below the map from 768 to 1279 px, a full-screen sheet below 768 px. |
| Basemap | The optional PMTiles file `site/public/basemap.pmtiles`, an extract of the metro bbox, the Metro outlines padded by 0.05 degree, from the Protomaps build. The map draws it when present (sandwiching thematic fills between the basemap geometry and place/road labels) and paper with the county outline when absent. |
| Pooled table | The contingency table summed over every published storm date at one scoring radius: one row per size class, the counts added, the metrics recomputed from the sums. `site/src/pool.ts` builds it in the browser; `site/scripts/pool_golden.py` is its Python oracle. |
| Threshold curve | The Scorecard chart of one metric (POD, FAR, CSI, or HSS) against the seven size classes in inches, y from 0 to 1, one marker per class; the HSS view carries the dashed literature line at 0.38. |
| Point check | The Try it tool that takes a pinned location across the 8-county Houston Metro (browser GPS, manual coordinates, Metro preset, or map click) and a Proximity radius, and summarizes archive swath proximity, SPC reports, NWS warnings, county power outage peaks, and county internet reachability troughs across every storm date. |
| Swipe compare | The Try it tool that draws two storm dates on two synced maps in one frame; a native range sets the split where the right map starts. |
| Scoring radius slider | The native range on the Score pane, the Scorecard, and the Tune tool that sets the scoring radius in whole kilometres from 0 to `radius_km_max`; every table re-scores from `pairs.json` at the chosen radius. |
| Method page | One of the six reading pages under `/method/<page>`: Data, Storm date, Size classes, Scoring, Limits, Impacts. Typed blocks (heading, prose, list, code, figure, caveat) from the one file `site/src/method/content.ts`, in a 680 px column. |
| Prose budget | The test on the Method content: at most 120 words above the fold per page, every sentence at most 25 words, no sentence that starts with an `-ing` form, and the forbidden word absent. `site/src/test/prose.ts`. |
| Guess-then-reveal | The Scoring page widget: a range from 0 to 1 for the pooled HSS of one size class at the default radius. Reveal shows the guess, the actual from the pooled `pairs.json`, and the signed difference. |
| Pipeline view | One of the three views under `/pipeline/<view>`: Runs, Archive, Sources. Each reads `pipeline.json`, the file `publish` writes beside `storms.json`. The sidebar lists the pipeline services, each present or missing, and shows the last publish age with a freshness dot once. |
| Run log | The Runs view table of publish runs, newest first: run time, package version, storm date count, file count. The pressed row opens the inspector with its storm dates. At most 50 runs, merged by `run_time`. |
| Archive coverage | The Archive view table: per year, the archive days, the days with a 12Z file, and that share as a bar; a total row closes it. Built from the archive index at publish time. |
| Replay frame | One cropped MESH frame of the 2-minute product inside a storm date, for an animation. Cut in PR G: about 720 CONUS GRIB2 files, about 1 GB per storm date (`docs/DECISIONS.md` row 8). |
| Impact window | 12:00 UTC on storm date D to 12:00 UTC on D+2: 192 steps of 15 minutes. The first 96 steps are the convective day. |
| Step | One 15-minute interval of the impact window, named by its start time in UTC and numbered 0 to 191. Step 0 starts at 12:00 UTC on D. |
| Slot | The quarter hour at or before the fetch time of an ODIN snapshot, in UTC (`odin.slot_of`). A rerun of a slot replaces the rows of each county that has a count. A step reads the snapshot whose slot equals the step start. |
| Warning polygon | One NWS storm-based warning polygon (`SV`, `TO`, or `FF`, significance `W`) from WFO HGX, with its begin and end time. `hailprint warnings` stores them per storm date. |
| Impact layer | A map layer with a time axis. There are three: the warnings layer, the power layer, and the internet layer. |
| Fill spec | `FillSpec` in `site/src/impact/fill-spec.ts`: the edges, bin names, labels, and bin function (`binOf`) of the county fill of one impact layer. `POWER_FILL` and `NET_FILL` are the two fill specs. |
| Time slider | The native range under the map over the 192 steps of the impact window. The step in the path `/storms/<date>/map/<step>` is its value. |
| Storm timeline | The chart under the time slider with strips on the 48-hour axis: power, the share out of the picked county; internet, the drop of the picked county; warnings, one bar per warning polygon; and report times, one tick per SPC report. A cursor marks the slider step, and a click on a strip moves it. |
| EAGLE-I | The ORNL record of customers out per county, one CSV per year, every 15 minutes, in UTC. `hailprint eaglei <year>` stores the metro rows. |
| ODIN | The ORNL open outage feed. It gives open incidents now and holds no history. `hailprint odin` stores one snapshot on each run (`api/odin.py` runs hourly; `odin.slot_of` buckets to the 15-minute slot). In the metro it holds CenterPoint customers only. |
| MCC | The EAGLE-I file `MCC.csv`: customers per county as of 2022. Its value is the denominator of the share out for every year. |
| Customers out | The count of customers without power in one county at one step, from EAGLE-I or ODIN. A count, never a cause. |
| Share out | Customers out divided by the MCC value of the county, at one step. A null step has no share. The share stops at 1, because the MCC is a modelled count that a utility count can pass. |
| Power file | `power.json` of one storm date: per metro county, the modelled customer count (MCC) and the customers out at each of the 192 steps, and one source, `eaglei` or `odin`. A file never mixes the two. |
| Power layer | The county fill of the share out at the slider step, and the power strip of the storm timeline. The fill control picks none or power. With an internet file on the date, it also picks internet. |
| CenterPoint customers only | The label on every value of an ODIN-sourced power file. Such a value is a lower bound. |
| IODA | The Georgia Tech Internet Outage Detection and Analysis service. Its `ping-slash24` signal counts the /24 address blocks in a county that answer active pings, every 10 minutes. Only 2022-03 to 2024-05 has a county signal. |
| Baseline | The median of the IODA signal over the 7 days before the impact window starts. A county with fewer than half of the 1008 baseline points has no baseline, and no ratio. |
| Ratio | The IODA signal of one step divided by the baseline, rounded to 3 places. The step value is the median of the signal points inside the step. A step with no point has a null ratio. |
| Reachability | The level of the IODA signal of one county at one step, against its baseline. The site words it as "internet reachability below baseline". It states a level, never a cause, and never says the internet is down. |
| Drop | 1 minus the ratio, never below zero. The site words it as "internet reachability below baseline". A drop states a level, never a cause. |
| Internet file | `internet.json` of one storm date: per metro county, the baseline and the ratio at each of the 192 steps, with the signal `ping-slash24`. `publish` writes it only with `--with-internet` (`docs/DECISIONS.md` row 14). |
| Internet layer | The county fill of the drop at the slider step, and the internet strip of the storm timeline. The fill bins are 0, under 2, 2 to 5, 5 to 10, 10 to 20, and 20 percent and up. |
| Publish lock | `files.lock(path)`: one publish run at a time. The lock file `site/data/publish.lock` holds the pid of the run. A heartbeat refreshes the lock mtime every `files.HEARTBEAT_S`. A lock from a dead pid, or one older than `files.STALE_LOCK_S`, is evicted. Otherwise a second run stops with exit 1. |
| Skipped day | A day that `candidates` leaves out of the ranking because its SPC daily CSV failed. `skipped-days.json` names it, `candidates` exits 3, and `publish` keeps its known report facts. A day with no SPC file (HTTP 404) is not a skipped day. |
| Missing candidate day | A candidate day with a 12Z file and no swath file. `hailprint candidates --missing` prints them newest first, with each date whose ingest failed last. |
| Nightly run | `hailprint cloud nightly` (`api/nightly.py` at 15:00 UTC): syncs state and public files down from Supabase Storage, runs index, missing candidate days, ingest, parcels (when the HCAD gdb is present), score, warnings, power, internet, and publish, at most `MAX_INGEST` storm dates, then syncs state and public files up. A failed ingest, parcels, score, warnings, power, or internet step, or a `candidates` exit 3 (a day left out), logs one line, and `publish` still runs; the run then returns 3 when `publish` exits 0. Passes `--with-internet` only when `PUBLISH_INTERNET=1`. A `publish` that fails some dates and builds at least one exits 3. State files sync up on every exit code. Public files sync up only on exit 0 or 3. A nonzero `publish` exit wins over a failed step. |
| State bucket | The private Supabase Storage bucket (`HAILPRINT_STATE_BUCKET`) that holds `raw/spc/` and `derived/`. |
| Public bucket | The public-read Supabase Storage bucket (`HAILPRINT_PUBLIC_BUCKET`) that holds `storms.json`, `pipeline.json`, and `storms/<date>/*` with `Cache-Control: max-age=60`. Old objects under `live/` stay until a later change removes them. |
| Cloud task | One `hailprint cloud` run: `nightly` and `odin` from the scheduled functions `api/nightly.py` (`0 15 * * *` UTC) and `api/odin.py` (`0 * * * *` UTC), and `backfill` and `parcels` by hand. |
| Tile error | A MapLibre `error` event that carries a `tile` field: one map tile failed to load. It leaves a gap, logs one console warning, and never fails the map load. An error without `tile`, or no `load` within `LOAD_TIMEOUT_MS` (15 000 ms), fails the load and releases the map. The timeout runs only while the tab is visible, and each return to visible restarts it. |
| Area boundary | `AreaBoundary` in `site/src/shell/area-boundary.tsx`. It wraps the page body inside the layout. A render throw shows the error state with Retry under the top bar, not a blank page. A new route path renders the page again. |
| Pinned location | The active `[lon, lat]` coordinate inside the 8-county Houston Metro in `site/src/state/pin.ts`. It stays in memory only and never writes to storage or URLs. |
| Proximity radius | The radius in whole kilometres (`1` to `20`, default `5`) around the pinned location for `Point check` swath, report, and warning queries. |
| Outage peak | The largest `shareOut` value and customer count for one Metro county across the 192 steps of `power.json`, with its UTC step time. |
| Reachability trough | The lowest `ping-slash24` ratio and largest drop below baseline for one Metro county across the 192 steps of `internet.json`, with its UTC step time. |
| Case study | One of the four named storm dates in the Storms header bar (`2024-05-28`, `2024-12-24`, `2023-06-23`, `2024-03-15`) with a one-click scenario switch. |
| Pooled receipt | The aggregated `Receipt` built across every loaded `pairs.json` file for the Scorecard, Guess-then-reveal, and Try it pooled views. |
| Report classifier | The per-report verification table (`hit`, `miss`, `false_alarm`, `correct_negative`, `excluded`) in `site/src/rescore.ts` at a chosen radius and size threshold. |
| ZIP exposure ledger | The cross-storm table in `site/src/storms/select.ts` that lists parcel counts for one 5-digit Houston ZIP on storm dates with ZIP-count data where the selected ZIP has positive exposure. |
| Field note | The plain-text citation string with storm date, coordinates or report count, radar-estimated hail size, and receipt provenance copied from the Storm stamp or Point inspector. |

