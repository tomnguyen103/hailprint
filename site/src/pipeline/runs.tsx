import { useRef, useState } from "preact/hooks";
import type { PipelineRun, SkippedLayers } from "../data/types";
import { href } from "../router";
import { Link } from "../shell/link";
import { EmptyState } from "../shell/states";

const SKIPPED_KEYS = ["warnings", "power", "internet"] as const;

function skippedTotal(skipped?: SkippedLayers): number | null {
  if (skipped === undefined) return null;
  return skipped.warnings + skipped.power + skipped.internet;
}

function nonZeroSkipped(skipped?: SkippedLayers): Array<[typeof SKIPPED_KEYS[number], number]> {
  if (skipped === undefined) return [];
  return SKIPPED_KEYS.flatMap((k) => (skipped[k] > 0 ? [[k, skipped[k]] as [typeof k, number]] : []));
}

/** The run log as a table of row buttons, newest first, and the inspector of the pressed run. */
export function Runs({ runs }: { runs: PipelineRun[] }) {
  const [picked, setPicked] = useState<string | null>(null);
  const table = useRef<HTMLTableElement>(null);
  if (runs.length === 0) {
    return (
      <EmptyState
        sentence="No publish runs in log."
        link={{ href: href({ area: "method", page: "data" }), label: "Read data method" }}
      />
    );
  }
  const run = runs.find((r) => r.run_time === picked) ?? runs[0]!;
  const skippedDetails = nonZeroSkipped(run.skipped_layers);

  /** ArrowDown and ArrowUp move focus between the row buttons; Enter and click press one. */
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const buttons = Array.from(table.current?.querySelectorAll<HTMLButtonElement>(".row-pick") ?? []);
    const focused = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (focused === -1) return;
    event.preventDefault();
    const next = event.key === "ArrowDown" ? Math.min(focused + 1, buttons.length - 1) : Math.max(focused - 1, 0);
    buttons[next]?.focus();
  };

  return (
    <div class="pane-grid">
      <section>
        <h2>Run log</h2>
        <div class="table-scroll">
          <table ref={table} class="table" aria-label="Run log" onKeyDown={onKey}>
            <thead>
              <tr>
                <th scope="col">Run time</th>
                <th scope="col" class="num">Version</th>
                <th scope="col" class="num">Storm dates</th>
                <th scope="col" class="num">Files</th>
                <th scope="col" class="num">Skipped</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => {
                const skipped = skippedTotal(r.skipped_layers);
                return (
                  <tr key={r.run_time}>
                    <th scope="row">
                      <button type="button" class="row-pick mono" aria-pressed={r === run} onClick={() => setPicked(r.run_time)}>
                        {r.run_time}
                      </button>
                    </th>
                    <td class="num">{r.package_version}</td>
                    <td class="num">{r.storm_dates.length}</td>
                    <td class="num">{r.file_count}</td>
                    <td class="num">{skipped === null ? "\u2014" : skipped}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <h2 aria-live="polite">
          Run <span class="mono">{run.run_time}</span>
        </h2>
        <div class="pane-note">
          <span class="mono">{run.file_count}</span> files, version <span class="mono">{run.package_version}</span>
          {run.commit !== undefined ? <>, commit <span class="mono">{run.commit.replace(/^([0-9a-f]{7})[0-9a-f]*/, "$1")}</span></> : null}
        </div>
        {skippedDetails.length > 0 ? (
          <div class="pane-note">
            Skipped layers:{" "}
            {skippedDetails.map(([layer, n], idx) => (
              <span key={layer}>
                {idx > 0 ? ", " : ""}
                {layer} <span class="mono">{n}</span>
              </span>
            ))}
          </div>
        ) : null}
        <ul class="date-list">
          {run.storm_dates.map((date) => (
            <li key={date}>
              <Link class="mono" href={href({ area: "storms", date, tab: "map" })}>
                {date}
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
