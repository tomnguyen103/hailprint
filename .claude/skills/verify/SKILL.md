---
name: verify
description: End-to-end check of the Hailprint site. Start command, seed step, and one flow line per verified scenario.
---

# Verify the Hailprint site

## Start

- Start command: `cd site && npm run dev` (Vite at http://localhost:5173). `.claude/launch.json` names it `site`.
- Seed step: the dev server reads `site/data/`. When `site/data/storms.json` is absent, run `uv run hailprint ingest 2024-05-28`, then `uv run hailprint candidates --top 20`, then `uv run hailprint publish`. `candidates` needs `uv run hailprint index` first. See [docs/getting-started.md](../../../docs/getting-started.md).
- Live endpoint: `uv run python api/live.py` (port 8787). The dev server sends `/api` there.
- Login step: none. The site has no accounts.

## Flows

Each line reads `<scenario> — <route or command> — <expected result>`.

- US-01.1 — `/storms/2024-05-28/score` at 1280 px — the sidebar header holds the hamburger and the brand; a click collapses the sidebar to the rail.
- US-01.2 — `/storms/2024-05-28/score` at 375 px — the top-bar hamburger opens the drawer with the brand in its header; Escape closes it.
- US-02.1 — `/storms/2024-05-28/score` — the breadcrumb reads Storms / 2024-05-28 / Score.
- US-04.1 — `/storms/2024-05-28/score` with the data files held — skeleton blocks fill the content width.
- US-04.3 — `/no/such/page` — one `h1` "Page not found" above the empty state.
- Remediation US-07.2 — `/try/point` with no pin — Cypress (77433) is pressed as an example, and `/storms/<date>/map` shows no pin.
- Remediation US-07.3 — `/pipeline/runs` — each service reads present or missing, and one line shows the last publish age.
- Remediation US-08.2 — `/storms/2024-05-28/score` at 375 px, open a report — the drawer dims the page, Tab stays inside, and Escape returns the focus.
- Remediation US-02.1 — `GET /api/live` on the deployed site — `now.commit` names the deployed commit.
- In-app API US-01.1 — `GET /api/live` on the deployed site — 200 with the four parts; a second request gives `x-vercel-cache: HIT`.
- In-app API US-01.3 — `GET /api/live?x=1` — 400 and `no-store`.
- In-app API US-03.6 — `GET` and `POST /api/odin` on the public site — no run starts.
- Review 2026-12-24 US-03.1 — `/live` with a county count above 0 and a share of 0 — the county row reads `<0.1%`.
- Review 2026-12-24 US-04.1 — `/storms/2024-05-28/map`, click the map, Pin point, then Unpin — the inspector stays open and the camera does not move.
- Owner list US-01.2 — `HAILPRINT_ROOT=<a git checkout> uv run hailprint cloud nightly` with test storage values — it stops before any network call and names `HAILPRINT_ROOT`.
- Owner list US-01.4 — `POST /api/nightly` with no schedule header on a local handler — 400, and no run starts.
- Owner list US-07.1 — `uv run hailprint power --missing` with ODIN day files and no EAGLE-I year — a county with no incident reads 0, and a step with no snapshot reads null.
- Owner list US-07.4 — `GET /api/live` in the first 3 hours after 12:00 UTC — the `spc-daily` source reads `ok` before SPC writes the file of the new day.
- Owner list US-02.2 — `uv run hailprint warnings 2024-05-28` in an empty `HAILPRINT_ROOT` — one warnings file with metadata; the live IEM answer passes each check.
- Owner list US-04.1 — open three storm dates in turn on a slow connection, then click Live — `/api/live` starts at once and the open storm requests abort.
- Owner list US-05.1 — `/storms/2024-05-28/map`, press Pin location, open search with Ctrl+K before the answer, then Escape — the search closes first and the inspector stays.
- Owner list US-05.2 — the production build under the headers of `vercel.json`, `/storms/2024-05-28/map` — the map draws with no CSP violation and no request to an outside host.
