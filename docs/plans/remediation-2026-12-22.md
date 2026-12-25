# Remediation plan, 2026-12-22

Status: `docs/DECISIONS.md` row 21 supersedes the Trigger.dev steps, and `publish` reads `VERCEL_GIT_COMMIT_SHA`.

This plan follows a full review of the repository at `09fa089`. It covers the pipeline, the Trigger.dev tasks, the site, the tests, the configuration, and the documents. It has three parts: the fixes that are done, the list for the owner to review, and the plan for the rest.

Finding IDs: `P` pipeline and cloud, `S` site logic, `U` site UI, `D` documents and config.

## Outcome

- The code is healthy. Every gate passed before and after the fixes.
- The most important finding is not in the code. **The Trigger.dev tasks appear to run code older than PR 59 (`25097a1`, 2026-11-29).** That code writes `skipped_layers` in every run entry. No production run entry up to 2026-12-22 has it. A merge to `main` therefore does not reach the pipeline. The Trigger.dev dashboard can confirm this.
- The nightly run has two weak points: one malformed SPC file stops the whole run, and the run takes about 40 minutes of a 60-minute limit.

## Part 1: fixed in the working tree

These fixes are commit `7ef0040` of the branch. Six files that already had uncommitted changes are untouched: `site/README.md`, `tests/conftest.py`, `tests/test_parity_fixture.py`, `tests/test_props_geo_io.py`, `tests/test_props_regressions.py`, and `tests/test_props_score.py`.

### Wrong or misleading results

| ID | Problem | Fix |
|---|---|---|
| S-02 | The map inspector and its field note said "below 0.75 in" for a point outside the radar crop, where no size is known. | Both now say "outside Harris MESH crop". |
| S-03, S-04 | In Point check, a missing or failed warnings or reports file counted as zero. | The table says "no data", the totals name the dates they leave out, and the CSV cell is empty. |
| S-09, U-06 | The receipt of a WCM storm date named the SPC daily CSV, and the field note listed SPC twice. | One receipt names `1955-2025_hail.csv.zip`. The copied note uses it. |
| S-11, U-19 | A null report count read "0 reports", and one report read "1 reports". | "no report count" and "1 report". |
| S-13 | A small county outage on `/live` read "0.0%". | It reads "<0.1%", as the storm pages do. |
| U-11 | A year with a missing day read 100 % coverage. | A share below 1 stops at 99 %. |
| U-18 | "% of storm parcels" divided by the total of the selected class. | "% of class parcels". |
| U-20, U-21 | The 2023-06-23 case study named Montgomery County. All 13 reports are in Harris County. The text existed twice. | Correct text, from one list. |
| U-54 | The Method page left out the WCM database. | Eight sources, with WCM. |
| D-06 | The commands on `/try/run` left out `index` and `candidates`, so `publish` failed on a fresh clone. | Both commands come first. |

### Broken behaviour

| ID | Problem | Fix |
|---|---|---|
| S-06, S-07, U-12 | A data refresh moved the map camera and cleared the selected point. | The camera moves only for a new storm date, a new pin, or a first live swath. |
| U-01 | Two drawers could open on top of each other on the Score tab. | The pane holds one open drawer. |
| U-02 | "Inspect on map" did nothing for a report outside the metro. | The button is hidden outside the metro box. See R-14 for the rest. |
| U-03 | A new page opened part-way down. | A new page starts at its top. Back still restores the position. |
| U-04 | Every browser tab had the title "Hailprint". | The title names the page. |
| U-05 | A data file opened in the tab in production and did not download. | The link carries the `download` query of Supabase Storage. Production returns `Content-Disposition: attachment` for it. |
| U-14 | A click before the swath loaded left an empty column. | One condition controls the column and the inspector. |
| U-15 | A failed swath or ZIP file gave no error on the Data tab. | Both show the error and Retry. |
| P-01 | An empty raster crop raised an `IndexError` that no caller handled. | `mesh.decode` raises a `RuntimeError` that names the file. |
| P-02 | The live lock sat in `data/derived/swaths/`, not at the documented path. | `data/derived/live.lock`. |
| P-03 | Every oversized POST response blamed Supabase Auth. | The error names the URL and the limit. |

### Not needed, or out of date

- P-04: removed the second copy of the HCAD owner-field list, and two aliases in `publish.py` and `cloud.py`.
- S-32, S-38, D-31, S-39: removed an unused route type, four unused colour tokens, a font name that never loads, and an unused variable in `basemap.sh`.
- D-08: declared `pandas`, `pyproj`, and `botocore`, which the code imports. No version changed.
- D-01, D-02, D-03, D-05: removed the links into `docs/solutions/`, which git no longer tracks. `.gitignore` now names the folder.
- D-10: added `make trigger` for the type check of the Trigger.dev code.
- D-11 to D-14, D-16, D-17, D-19: corrected `CLAUDE.md`, the getting-started guide, the glossary, and decision row 17.
- D-07 and the deploy step: `docs/operations.md` now states both.

### Evidence

| Check | Result |
|---|---|
| `ruff check`, `ruff format --check`, `pyright` | Pass |
| `pytest` | 1158 passed, 4 skipped (three need the network, one is a benchmark) |
| Site type checks, Vitest, build | Pass, 877 tests |
| Playwright, dev server and production build | 8 of 8 on each |
| Type check of `trigger/` | Pass |
| Impeccable detector on `site/src` | 0 findings |
| Browser | Score, Data, Map, Point check, Method, and Archive checked at desktop width. Score and Archive checked at 375 px. |

`make` is not installed on this machine, so the Makefile targets did not run. The commands inside them did.

## Part 2: for the owner to review

### Decisions

Each row waits for one answer. The recommendation is the default that the plan assumes.

| ID | Question | Recommendation |
|---|---|---|
| R-01 | Deploy the pipeline to Trigger.dev? The production tasks run old code. | Yes, right after PR 1 merges. |
| R-02 | One malformed SPC daily file makes `candidates` fail, and the nightly publishes nothing. Skip that day instead? | Skip the day, print it, and exit 3. Keep the stop when every day is bad. |
| R-03 | A new storm date has no parcel counts in the cloud, for example 2026-12-13. How do they get there? | Run `parcels` on this machine and upload the result by one documented command. Keep the HCAD file out of the cloud. |
| R-04 | The 2024-05-28 case study is named "Derecho". Plan v6 row V15 puts the derecho on 2024-05-16. | Rename it "2024-05-28 Hail", or give another name. |
| R-05 | Point check sets a shared Cypress pin on first open. That pin then moves every storm map. | Show the Cypress result without a stored pin. |
| R-06 | The three largest hail classes are hard to see in dark mode. Class 7 has a contrast of 1.07 to 1.17. | Add a dark hail ramp to `design.md` and the tokens. |
| R-07 | Every service dot on Pipeline shows the age of the last publish, not of its source. A test pins this. | Show "present" or "missing" for each service. |
| R-08 | The hour bar uses reports within 50 km, and the count beside it uses Harris County. 2024-03-15 shows 2 against 20. | Label both numbers. |
| R-09 | The content policy allows every Supabase project and an unused Protomaps host. | Name the one Supabase host. Drop the unused host. |
| R-10 | `docs/design/captures` holds 174 images (18 MB). `docs/reports/evidence` holds 6.4 MB, and six live images have no link. | Delete the six. Keep the rest, or move them out of git. |
| R-11 | Delete the ignored leftovers `dist/` (18 MB), `.trigger/tmp`, and `site/test-results`? | Yes. Tools rebuild all three. |
| R-12 | Untrack `.hallmark/log.json`, and drop the unused `*.cron` line in `.gitattributes`? | Yes. |

### Findings without a decision

**Pipeline**

| ID | Severity | Finding |
|---|---|---|
| P-10 | Medium | The nightly publish starts near 14:10 UTC for a 13:30 cron. The local steps take less than a minute. The cause is not known. |
| P-11 | Medium | No nightly run entry exists for 2026-11-25, nor for 2026-11-04 to 2026-11-13. The repository defines no alert for a missed run. |
| P-12 | Medium | `package_version` is always `0.1.0`, so a receipt cannot identify the code that wrote it. |
| P-13 | Medium | `nightly` takes the top five missing dates. Five dates that always fail block every other date. |
| P-14 | Low | A past SPC day with a 404 is fetched again on each run. |
| P-15 | Low | `live` downloads and builds before it takes its lock. |
| P-16 | Low | The cloud runner replaces about 20 module globals to set its paths. |
| P-17 | Low | All tasks share one `maxDuration`, and no task sets retries. The code imports the deprecated `@trigger.dev/sdk/v3` path. |
| P-18 | Low | `syncEnvVars` copies variables from the machine that deploys. A stale local value can replace the cloud value. |
| P-19 | Low | `SUPABASE_S3_ACCESS_KEY_ID` can hold three values in one string. |
| P-20 | Low | `raster.attrs["product"]` is wrong for the 60-minute file. Three functions list S3 pages in three ways. Four helpers serve tests only. |
| P-21 | Low | `sbw` validates rows outside the window, so one bad old row can fail a date. |

**Site data and maps**

| ID | Severity | Finding |
|---|---|---|
| S-05 | Medium | A pin farther than 50 km from Harris County shows 0 reports, where the data does not reach. |
| S-01 | Low | Rounding differs between Python and TypeScript. Ticket 06 of `.scratch/property-invariants` already plans the fix. |
| S-10 | Low | Site distances use one scale factor. The error reaches about 17 m over 19 km. |
| S-12 | Low | A live map with no valid cell reads "0.00 in". |
| S-14, S-15 | Low | The map step is lost after a tab change. A jump does not stop playback. |
| S-16, R-14 | Low | A pin inside the metro box and outside the eight counties is accepted, then removed when the counties load. |
| S-18, S-19, S-20 | Low | A failed file hides the power commands, blocks all of Point check, or hides the live county lines. |
| S-23, S-24 | Low | The schema and the browser guard disagree on required fields. |
| S-25, S-26, S-31 | Low | Each time step repeats map work that did not change. |
| S-28 | Low | A map that is still loading is not destroyed when the page changes. |
| U-10 | Low | An open Pipeline page never refreshes. |

**Site UI and accessibility**

| ID | Severity | Finding |
|---|---|---|
| U-42 to U-49 | Low | Focus escapes the drawer on a phone. Heading levels skip. Search results take up to 20 Tab stops. The receipt popover takes no focus. Chart points have no role. Status relies on colour. |
| U-16, U-17 | Low | The ZIP filter survives a change of storm date. |
| U-26 | Low | A refused clipboard gives no message. |
| U-31 | Low | The "miss" and "false alarm" badges have no style. |
| U-34 to U-41 | Low | Small breaks of `design.md`: legend spacing, a clipped tab line, number weights, mono text, control heights, and backdrop colours. |
| U-45, U-50, U-56 | Low | A county result changes the storm date. Some date buttons cannot open in a new tab. The brand link adds one dead Back step. |
| U-51 to U-53 | Low | The Scorecard computes a hidden matrix. A listener binds again on each step. Seven chips repeat one receipt. |

**Cleanup**

- S-33 to S-37, U-22 to U-29, U-32, U-33: code that only tests use, repeated helpers, and unused CSS.
- D-15: `needs_bash` in `tests/conftest.py` is unused.
- D-20 to D-25: old status lines in the roadmap, plan v5, the week 8 report, and the refactor review.
- D-26 to D-29: `design.md` lacks the map tokens and the drawer close button. A `plot.py` comment says that the site uses the same colours, and it does not.
- D-38: two SPC fixtures hold the same bytes.

## Part 3: the plan

### Status

The owner approved each recommendation on 2026-12-22. One pull request from `fix/remediation-2026-12-22` holds the work.

| PR | State | What stays open |
|---|---|---|
| 1 | Done | The deploy follows the merge. |
| 2 | Done | An upload of the parcel files (ticket 5) needs the storage variables, which only the owner has. |
| 3 | Part | Ticket 1 prints the seconds of each step. Ticket 2 waits for one nightly run with these numbers. The failure alert is a setting in the Trigger.dev dashboard. |
| 4 | Done | The schema and the browser guard require the same keys. |
| 5 | Done | None. |
| 6 | Part | Ticket 3 (P-19) waits for new secret variables, which only the owner can set. |
| 7 | Part | Done: one S3 listing, the raster attributes, the warnings filter, the matrix on the Curve view, and the site code that only tests used. Also done: S-33, S-36, and U-22, one helper each for the age text and the point-in-polygon test. S-34, S-35, S-37, U-23 to U-25, U-27 to U-29, U-32, U-33, and D-15 are done too. `harris_days` and `wcm_last_day` moved to their tests. Three helpers stay: `convective_day` and `share_bin`, which the local branch `test/property-invariants` calls, and `metro_bbox`, the documented source of the basemap bounds. Open: P-16. |
| 8 | Done | The rest of the captures stay in git (R-10). |

One ticket is one reviewable change with one check. Each pull request can merge alone, except where "After" names another.

| PR | Subject | Tickets | After | Your time |
|---|---|---|---|---|
| 1 | Land the fixes | 2 | none | 20 min |
| 2 | Pipeline resilience | 5 | 1 | 5 min |
| 3 | Nightly time and alerts | 3 | 1 | 15 min |
| 4 | Honest site data | 6 | 1 | 5 min |
| 5 | Accessibility and dark mode | 5 | 1 | 10 min |
| 6 | Deploy and security config | 4 | 2 | 10 min |
| 7 | Cleanup | 4 | 4, 5 | 5 min |
| 8 | Documents and repository size | 3 | none | 5 min |

### PR 1: land the fixes

1. **Commit.** Commit your property-test work first. Then commit this diff on `fix/audit-2026-12-22`. The two sets share no file.
2. **Deploy (R-01).** Run `npx trigger.dev deploy --dry-run`, then `npx trigger.dev deploy`. Check first that the local `.env` holds the production values (P-18).
   Check: the next nightly run entry in `pipeline.json` has `skipped_layers`.
   Rollback: promote the previous version in the Trigger.dev dashboard.

### PR 2: pipeline resilience

1. **A bad SPC day is skipped (R-02).** Files: `candidates.py`, `reports.py`, `cloud.py`. Collect the failures per day. Leave the bad day out, print its date, and exit 3. Raise when every day fails.
   Check: a test with one non-UTF-8 file ranks the other days. A cloud test shows that `publish` still runs.
2. **A receipt names its code (P-12).** Files: `publish.py`, `trigger.config.ts`, the schemas, the browser guard. Set `HAILPRINT_COMMIT` at deploy and write it in each run entry of `pipeline.json`. Make the field optional, because old entries lack it.
   Check: a schema test with the field and without it. The Pipeline page shows it.
3. **Failed dates do not block others (P-13).** File: `candidates.py`. Record the failed attempts per date in derived state, and rank these dates last.
   Check: with five failing dates and one good date, the second run ingests the good date.
4. **Fewer repeat requests, and an earlier lock (P-14, P-15).** Cache a 404 of a day older than `FRESH_DAYS`. Take the live lock before the build.
   Check: a second run makes no request for that day. A second live run stops before the download.
5. **Parcel counts for new dates (R-03).** Add a command that uploads local parcel files to the state bucket.
   Check: 2026-12-13 shows ZIP counts after the next nightly.

### PR 3: nightly time and alerts

1. **Measure.** Read the Trigger.dev log of one nightly run. Print the seconds of each step in `cloud.py`.
   Check: the log accounts for the 40 minutes. Do not tune before this ticket is done.
2. **Fix the slowest step.** Choose the change from the numbers. The first suspects are the queue wait, the image start, the state download, and the S3 listing (18 s locally).
   Check: `publish` starts within 15 minutes of the cron.
3. **Alert on failure (P-11).** Turn on Trigger.dev failure alerts. Show a stale warning on the site when `storms.json` is older than 36 hours.
   Check: a test with an old `run_time` shows the warning.

### PR 4: honest site data

1. Outside the 50 km buffer, the report cell says "outside the report area" (S-05).
2. Point check shows its default result without a stored pin (R-05).
3. The stamp labels both report scopes (R-08), and the service dots follow R-07.
4. A null live maximum says "no data" (S-12). An open Pipeline page refreshes (U-10).
5. One failed file affects only its own part of the page (S-18, S-19, S-20).
6. The schema and the guard require the same fields (S-23, S-24).

Check for each ticket: one unit test that fails before the change, and one browser look at 1280 px and 375 px.

Ticket 06 of `.scratch/property-invariants` stays in its own batch (S-01).

### PR 5: accessibility and dark mode

1. Add the dark hail ramp to `design.md` first, then to the tokens (R-06). Check: each class has a contrast of at least 3:1 against the dark map background.
2. Trap focus in the drawer below 768 px, and correct the heading levels (U-42, U-43).
3. Make search one Tab stop, and announce "No matches" (U-44).
4. Move focus into the receipt popover, give the chart points a role, and add text to the status dots (U-46 to U-48).
5. Style the outcome badges, and correct the small `design.md` breaks (U-31, U-34 to U-41).

Check for the set: the impeccable detector reports 0 findings, and one full keyboard pass works.

### PR 6: deploy and security config

1. Tighten the content policy (R-09). Files: `vercel.json`, `tests/test_readme.py`. Check: the map, the data, and the fonts load on a Vercel preview with no console error.
2. Read cloud variables from the Trigger.dev environment only (P-18). Check: a dry run copies no local value.
3. Split the access key into named variables (P-19). Set the new variables in Trigger.dev before the merge. Check: the `hello` task passes.
4. Set `maxDuration` and retries for each task, and use the current SDK import (P-17). Check: the type check passes and one manual run of each task succeeds.

### PR 7: cleanup

1. Remove the code that only tests use, and join the repeated helpers.
2. Remove the unused CSS, and compute the Scorecard matrix only on the Curve view.
3. Use one S3 page listing, and correct the raster attributes (P-20). Filter warnings before validation (P-21).
4. Pass a path object through the cloud runner in place of the replaced globals (P-16). This is the one larger refactor. Do it last, or leave it.

Check: no visible change, the same published bytes for one storm date, and all gates pass.

### PR 8: documents and repository size

1. Correct the old status lines, `design.md`, and the `plot.py` comment (D-20 to D-29).
2. Apply R-04, R-10, and R-12. A delete does not shrink the git history. A history rewrite is not part of this plan.
3. Delete the ignored leftovers after your yes (R-11).

### Constraints

| Constraint | Type |
|---|---|
| Only the owner deploys to Trigger.dev and changes its variables. | Real |
| GitHub Actions stay off, so the gates run on this machine. | Inherited, from `docs/DECISIONS.md` row 18 |
| HCAD owner fields never reach an output. | Real |
| No published file has shown the running code version. | Missing check. PR 2 ticket 2 adds it. |
| The repository defines no alert for a missed nightly run. | Missing check. PR 3 ticket 3 adds it. |
| The cause of the 40 minutes is unknown. | Missing check. PR 3 ticket 1 adds it. |

### Order

Do PR 1 first, because no pipeline fix has an effect until the deploy. PR 2 and PR 3 protect the nightly run. PR 4 and PR 5 touch different parts of the site, and one builder does them in turn. PR 7 comes after both, so the cleanup does not move code under them.
