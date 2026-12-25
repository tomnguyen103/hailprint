import { useMemo, useState } from "preact/hooks";
import { DATA_BASE, fetchJson } from "../data/fetch";
import { guardPairs } from "../data/guard";
import { DataError, type ReportsFile, type Storm, type TableRow } from "../data/types";
import { METRIC_LABELS, formatInches } from "../format";
import { scoredCount } from "../pool";
import { rescore } from "../rescore";
import { RULER } from "../ruler";
import { MetricText } from "../shell/metric-text";
import { RadiusSlider } from "../shell/radius-slider";
import { ReceiptChip } from "../shell/receipt-chip";
import { ErrorState, LoadingState } from "../shell/states";
import { ThresholdDrawer } from "../shell/threshold-drawer";
import { type Load, useLoad } from "../state/load";
import { DEFAULT_MAX_RADIUS_KM, clampRadiusKm, useRadiusKm } from "../state/radius";
import { ReportClassifierTable } from "./report-classifier-table";

const FILE = "pairs.json";

/** The one open detail drawer of the pane: a size class or a report of one version of the pairs file. */
type Peek = { key: string } & ({ kind: "class"; mm: number } | { kind: "report"; id: number });

/** Render the single-storm verification scorecard and radius slider. */
export function ScorePane({
  storm,
  runTime,
  radiusKm: defaultRadiusKm,
  maxRadiusKm: indexMaxRadiusKm = DEFAULT_MAX_RADIUS_KM,
  reports,
}: {
  storm: Storm;
  runTime?: string;
  radiusKm?: number;
  maxRadiusKm?: number;
  reports: Load<ReportsFile> & { retry: () => void };
}) {
  const pairsKey = runTime ? `${runTime}:${storm.files.pairs}` : storm.files.pairs;
  const pairs = useLoad(pairsKey, (signal) => fetchJson(storm.files.pairs, guardPairs, DATA_BASE, signal));
  const [selected, setSelected] = useState(RULER[0]!.threshold_mm);
  const [openPeek, setPeek] = useState<Peek | null>(null);
  const peek = openPeek?.key === pairsKey ? openPeek : null;
  const data = pairs.status === "ready" ? pairs.data : null;
  const fallbackRadius = data?.radius_km_default ?? defaultRadiusKm ?? 5;
  const [radiusKm, setRadiusKm] = useRadiusKm(fallbackRadius);

  const maxRadiusKm = pairs.status === "ready" ? pairs.data.radius_km_max : indexMaxRadiusKm;
  const activeRadiusKm = clampRadiusKm(radiusKm, maxRadiusKm) ?? 0;
  const table = useMemo<{ rows: TableRow[] } | { error: DataError } | null>(() => {
    if (data === null) return null;
    try {
      return { rows: rescore(data, activeRadiusKm) };
    } catch (error) {
      if (error instanceof DataError) return { error };
      return { error: new DataError(FILE, error instanceof Error ? error.message : String(error)) };
    }
  }, [data, activeRadiusKm]);

  if (pairs.status === "error") return <ErrorState error={pairs.error} onRetry={pairs.retry} />;
  if (pairs.status === "loading" || table === null) return pairs.showLoading ? <LoadingState file={FILE} shape="table" /> : null;
  if ("error" in table) return <ErrorState error={table.error} onRetry={pairs.retry} />;

  const receipt = pairs.data.receipt;
  const row = table.rows.find((r) => r.threshold_mm === selected) ?? table.rows[0];
  const peekRow = peek?.kind === "class" ? (table.rows.find((r) => r.threshold_mm === peek.mm) ?? null) : null;
  const scored = scoredCount(pairs.data, activeRadiusKm);
  const reportsGeo = reports.status === "ready" ? reports.data : null;
  return (
    <>
      <section>
        <h2>Per-class table</h2>
        <RadiusSlider value={activeRadiusKm} max={maxRadiusKm} onChange={(next) => setRadiusKm(next, maxRadiusKm)} />
        <div class="pane-note">
          Radius <span class="mono">{activeRadiusKm} km</span> &middot; <span class="mono">{scored}</span> scored {scored === 1 ? "report" : "reports"} &middot;{" "}
          <span class="mono">{pairs.data.reports.length - scored}</span> near crop edge &middot;{" "}
          <ReceiptChip receipt={receipt} file={FILE} />
        </div>
        <div class="table-scroll">
          <table class="table table-fit">
            <thead>
              <tr>
                <th scope="col">Size class</th>
                <th scope="col" class="num">
                  {METRIC_LABELS.csi}
                </th>
                <th scope="col" class="num">
                  {METRIC_LABELS.hss}
                </th>
                <th scope="col" class="num">Swath km²</th>
              </tr>
            </thead>
            <tbody>
              {table.rows.map((r) => (
                <tr key={r.threshold_mm}>
                  <th scope="row">
                    <button
                      type="button"
                      class="class-pick"
                      aria-pressed={r.threshold_mm === selected}
                      onClick={() => {
                        setSelected(r.threshold_mm);
                        setPeek({ key: pairsKey, kind: "class", mm: r.threshold_mm });
                      }}
                    >
                      &ge; {formatInches(r.threshold_in)}
                    </button>
                  </th>
                  {(["csi", "hss"] as const).map((m) => (
                    <td key={m} class="num">
                      <MetricText value={r[m]} />
                    </td>
                  ))}
                  <td class="num">{r.swath_km2.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {reports.status === "error" ? <ErrorState error={reports.error} onRetry={reports.retry} /> : null}
      {row ? (
        <ReportClassifierTable
          stormDate={storm.storm_date}
          pairs={pairs.data}
          reportsGeo={reportsGeo}
          radiusKm={activeRadiusKm}
          thresholdMm={row.threshold_mm}
          thresholdIn={row.threshold_in}
          peekId={peek?.kind === "report" ? peek.id : null}
          onPeek={(id) => setPeek(id === null ? null : { key: pairsKey, kind: "report", id })}
        />
      ) : null}
      <ThresholdDrawer
        row={peekRow}
        scoredCount={scored}
        subtitle={peekRow ? `${peekRow.threshold_mm} mm · ${activeRadiusKm} km radius` : undefined}
        receipt={receipt}
        file={FILE}
        onClose={() => setPeek(null)}
      />
    </>
  );
}
