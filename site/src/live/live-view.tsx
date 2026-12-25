import "../styles/storms.css";
import "../styles/pipeline.css";
import "../styles/live.css";
import type { LiveFile } from "../data/types";
import { formatCount, formatInches } from "../format";
import { ODIN_LABEL, percentText } from "../impact/power";
import { href } from "../router";
import { RULER } from "../ruler";
import { Link } from "../shell/link";
import { ErrorState, LoadingState } from "../shell/states";
import { type LiveData, useLive } from "../state/live";
import { LiveMap } from "../storms/map/live-map";
import { ageMinutes, formatAge, freshness } from "./freshness";

const LIVE_SOURCE = "api/live";
/** The raster holds no value over the county, so no size exists to print. */
const NO_VALUE = "no radar value in the raster";

/** One status sentence for the 24 h live window: largest size class when present, else the quiet finding. */
export function statusSentence(now: LiveFile): string {
  if (now.mesh.class_count > 0) {
    const index = Math.min(now.mesh.class_count, RULER.length) - 1;
    const mark = RULER[index]!;
    return `Radar-estimated hail size at or above ${mark.threshold_in.toFixed(2)} in (${mark.object}) fell over Harris County in the last 24 h.`;
  }
  return "No radar-estimated hail size at or above 0.75 in over Harris County in the last 24 h.";
}

function ageText(iso: string, now: Date): string {
  const age = ageMinutes(iso, now);
  return age === null ? "unknown" : formatAge(age);
}

/** Render the 24-hour Harris County live monitoring view content. */
export function LiveViewContent({
  data,
  newest = null,
  now = new Date(),
}: {
  data: LiveData;
  newest?: string | null;
  now?: Date;
}) {
  const { now: live } = data;
  const state = freshness(live.run_time, now);
  const runAge = ageText(live.run_time, now);
  // a failed source sends a count of 0
  const failed = (source: string) => live.sources.some((s) => s.source === source && !s.ok);
  const isQuiet = live.mesh.class_count === 0 && live.reports.count === 0 && !failed("spc-daily");

  const max24Value = live.mesh.max_mesh_mm !== null ? formatInches(live.mesh.max_mesh_mm / 25.4) : "none";
  const max24Note =
    live.mesh.max_mesh_mm !== null
      ? `${live.mesh.max_mesh_mm.toFixed(1)} mm \u00b7 ${live.mesh.class_count} ${live.mesh.class_count === 1 ? "class" : "classes"}`
      : NO_VALUE;

  const lastHourValue =
    live.last_hour === null
      ? "\u2014"
      : live.last_hour.max_mesh_mm !== null
        ? formatInches(live.last_hour.max_mesh_mm / 25.4)
        : "none";
  const lastHourNote =
    live.last_hour === null
      ? "unavailable"
      : live.last_hour.max_mesh_mm !== null
        ? `${live.last_hour.max_mesh_mm.toFixed(1)} mm`
        : NO_VALUE;

  const reportsValue = failed("spc-daily") ? "\u2014" : formatCount(live.reports.count);
  const reportsNote = failed("spc-daily")
    ? "unavailable"
    : live.reports.max_size_in !== null
      ? `50 km buffer, max ${formatInches(live.reports.max_size_in)}`
      : "50 km buffer";
  const warningsValue = failed("iem")
    ? "\u2014"
    : `${formatCount(live.warnings.active)} / ${formatCount(live.warnings.count)}`;
  const warningsNote = failed("iem") ? "unavailable" : "active / 24 h total";
  const powerValue = live.power === null ? "\u2014" : formatCount(live.power.customers_out);
  const powerNote = live.power === null ? "unavailable" : ODIN_LABEL;

  return (
    <div class="live-page">
      <header class="live-header">
        <div class="live-title-row">
          <h1>{"Live \u00b7 Harris County"}</h1>
          <span class="live-freshness" data-freshness={state}>
            <span class="dot" data-state={state === "fresh" ? "ok" : "missing"} aria-hidden="true" />
            <span class="live-freshness-state">{state}</span>
            <span>{runAge}</span>
          </span>
        </div>
        <div class="live-status-row">
          <p class="live-status">{statusSentence(live)}</p>
          {isQuiet && newest !== null ? (
            <p class="live-newest">
              Newest storm date:{" "}
              <Link class="mono" href={href({ area: "storms", date: newest, tab: "map" })}>
                {newest}
              </Link>
            </p>
          ) : null}
        </div>
        <p class="live-window mono">
          Window {live.window.start} to {live.window.end}
        </p>
      </header>

      {data.notes.length > 0 ? (
        <ul class="live-notes" aria-label="Layer warnings">
          {data.notes.map((note) => (
            <li key={note} class="mono">
              {note}
            </li>
          ))}
        </ul>
      ) : null}

      <section class="live-stats" aria-label="24-hour live summary" data-primary-region>
        <div class="live-stat">
          <span class="section-label">Max 24 h</span>
          <span class="live-stat-value">{max24Value}</span>
          <span class="live-stat-note">{max24Note}</span>
        </div>
        <div class="live-stat">
          <span class="section-label">Max last hour</span>
          <span class="live-stat-value">{lastHourValue}</span>
          <span class="live-stat-note">{lastHourNote}</span>
        </div>
        <div class="live-stat">
          <span class="section-label">SPC reports</span>
          <span class="live-stat-value">{reportsValue}</span>
          <span class="live-stat-note">{reportsNote}</span>
        </div>
        <div class="live-stat">
          <span class="section-label">HGX warnings</span>
          <span class="live-stat-value">{warningsValue}</span>
          <span class="live-stat-note">{warningsNote}</span>
        </div>
        <div class="live-stat">
          <span class="section-label">Customers out</span>
          <span class="live-stat-value">{powerValue}</span>
          <span class="live-stat-note">{powerNote}</span>
        </div>
      </section>

      {live.power !== null && live.power.counties.length > 0 ? (
        <dl class="live-counties" aria-label="Metro county customers out">
          {live.power.counties.map((county) => (
            <div key={county.fips} class="live-county">
              <dt>{county.name}</dt>
              {/* the feed rounds a small share to 0, and a count above 0 never reads as 0% */}
              <dd>{`${formatCount(county.customers_out)} (${county.customers_out > 0 && county.share_out === 0 ? "<0.1%" : percentText(county.share_out)})`}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      <section class="live-map-section" aria-label="Live map">
        <LiveMap swath={data.swath} reports={data.reports} warnings={data.warnings} />
      </section>

      <section class="live-sources" aria-labelledby="live-sources-heading">
        <h2 id="live-sources-heading">Source clocks</h2>
        <div class="table-scroll">
          <table class="table">
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Product</th>
                <th scope="col">Valid time</th>
                <th scope="col" class="num">
                  Fetch age
                </th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {live.sources.map((row) => (
                <tr key={`${row.source}-${row.product}`}>
                  <th scope="row" class="mono">
                    {row.source}
                  </th>
                  <td class="mono">{row.product}</td>
                  <td class="mono">{row.valid_time ?? "\u2014"}</td>
                  <td class="num">{ageText(row.fetched_at, now)}</td>
                  <td>
                    <span class="live-source-status" data-ok={row.ok}>
                      <span class="dot" data-state={row.ok ? "ok" : "missing"} aria-hidden="true" />
                      <span>{row.ok ? "ok" : row.message ? `error: ${row.message}` : "error"}</span>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/** The `/live` page: loads `/api/live` and renders the monitoring view. */
export function LiveView({ newest = null }: { newest?: string | null }) {
  const live = useLive();
  if (live.status === "error") return <><h1 class="visually-hidden">Live</h1><ErrorState error={live.error} onRetry={live.retry} /></>;
  if (live.status === "loading") return live.showLoading ? <><h1 class="visually-hidden">Live</h1><LoadingState file={LIVE_SOURCE} shape="stats" /></> : null;
  return <LiveViewContent data={live.data} newest={newest} now={live.now} />;
}

