# Documentation

Every document in the repo, grouped by purpose. The guides in this folder describe the current code. The plans, reports, and audits are historical records and stay as written.

## Guides

| Document | Contents |
|---|---|
| [getting-started.md](getting-started.md) | Requirements, install, the data sources, the CLI commands, and the checks |
| [operations.md](operations.md) | The app functions, the Supabase Storage buckets, and the environment variables |
| [DECISIONS.md](DECISIONS.md) | The adopted answers and the standing constraints |
| [../site/README.md](../site/README.md) | The site commands, routes, data path, basemap, Vercel fields, and dev harness |
| [../GLOSSARY.md](../GLOSSARY.md) | The domain terms used in code, tests, commits, and chat |
| [../design.md](../design.md) | The locked design system: tokens, archetypes, and layout rules |
| [drafts/hcad-gis-reuse-email.md](drafts/hcad-gis-reuse-email.md) | The draft request to HCAD for the reuse terms of the parcel GIS download |

## Design and audits

| Document | Contents |
|---|---|
| [design/direction.md](design/direction.md) | The design direction record of the shell build and its recommendations; `design.md` wins |
| [design/ui-evidence.md](design/ui-evidence.md) | The capture evidence of the UI work, with the captures under [design/captures/](design/captures/) |
| [audits/ui-audit-2026-11-24.md](audits/ui-audit-2026-11-24.md) | The UI audit and update plan of 2026-11-24 |

## Plans

[plans/consolidated-roadmap.md](plans/consolidated-roadmap.md) is the one ledger of every phase. The other plans follow, newest first.

| Document | Contents |
|---|---|
| [plans/consolidated-roadmap.md](plans/consolidated-roadmap.md) | Every phase with its plan, its pull requests, and its status, plus the open items |
| [plans/review-2026-12-24.md](plans/review-2026-12-24.md) | The 2026-12-24 review: the production check, what is fixed, and the list for the owner with a plan for each row |
| [plans/remediation-2026-12-22.md](plans/remediation-2026-12-22.md) | The 2026-12-22 review: what is fixed, what the owner decides, and the plan for the rest |
| [plans/live-data.md](plans/live-data.md) | Plan for the live data refresh through Supabase Storage (shipped) |
| [plans/refactor-review.md](plans/refactor-review.md) | The refactor plan from the 2026-10-28 codebase review |
| [plans/plan-v6.md](plans/plan-v6.md) | Plan for PRs I to N: warnings, power, and internet layers on one time-slider map (shipped) |
| [plans/plan-v5.md](plans/plan-v5.md) | Plan for PRs A to H: audit findings, site architecture, viewer actions (shipped) |
| [plans/plan-v4.md](plans/plan-v4.md) | Approved week-1 plan: pitch, evidence, scope, scorecard design, licences, risks, budget; the kickoff prompt is its appendix |
| [plans/research.md](plans/research.md) | The research before plan v4: the scoring rubric and the receipts of lanes A, B, and C |

## Weekly reports

Screenshots and other evidence live under [reports/evidence/](reports/evidence/).

| Document | Contents |
|---|---|
| [reports/week-01.md](reports/week-01.md) | Week 1: the spike, one 12Z file per storm date |
| [reports/week-02.md](reports/week-02.md) | Week 2: aligned ingest, archive index, candidate days, parcel counts |
| [reports/week-03.md](reports/week-03.md) | Week 3: the verification scorer (PR C) |
| [reports/week-04.md](reports/week-04.md) | Week 4: the published files for the site (PR D) |
| [reports/week-05.md](reports/week-05.md) | Week 5: the site shell and the Storms workspace (PR E) |
| [reports/week-06.md](reports/week-06.md) | Week 6: Scorecard and Try it (PR F) |
| [reports/week-07.md](reports/week-07.md) | Week 7: Method and Pipeline (PR G) |
| [reports/week-08.md](reports/week-08.md) | Week 8: ship preparation (PR H), the dry run, and the first owner steps (superseded by [operations.md](operations.md)) |

## Solutions

Learn-loop entries hold one problem, its root cause, and the fix. They live in `docs/solutions/` on the owner's machine only. Git ignores that folder, so a clone does not contain it.
