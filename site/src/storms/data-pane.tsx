import { useState } from "preact/hooks";
import { DATA_BASE, fetchJson } from "../data/fetch";
import { guardPairs, guardReports, guardSwath, guardWarnings, guardZipCounts } from "../data/guard";
import type {
  InternetFile,
  PowerFile,
  Receipt,
  ReportsFile,
  Storm,
  SwathFile,
  WarningsFile,
  ZipCounts,
} from "../data/types";
import { InternetTable, PowerTable, TimelineTables } from "../impact/timeline-tables";
import { href } from "../router";
import { Link } from "../shell/link";
import { ReceiptChip } from "../shell/receipt-chip";
import { ReceiptList } from "../shell/receipt-list";
import { ErrorState, LoadingState } from "../shell/states";
import { type Load, useLoad } from "../state/load";

const FILE = "pairs.json";

/** One published file: a download link, with its receipt chip when the file carries a receipt, or "none". */
export function FileItem({ name, path, receipt }: { name: string; path: string | null; receipt: Receipt | null }) {
  if (path === null) {
    return (
      <>
        <span class="mono">{name}</span>, none
      </>
    );
  }
  // browsers ignore the download attribute on another origin; Supabase Storage reads the query instead
  return (
    <>
      <a class="mono" href={`${DATA_BASE}${path}?download=${name}`} download>
        {name}
      </a>
      {receipt === null ? null : (
        <>
          {" "}
          <ReceiptChip receipt={receipt} file={name} />
        </>
      )}
    </>
  );
}

interface Props {
  storm: Storm;
  runTime?: string;
  /** Optional reports file load from the workspace; fetched internally when omitted. */
  reports?: Load<ReportsFile> & { retry: () => void };
  /** The power file load from the workspace, which also feeds the map. */
  power: Load<PowerFile | null> & { retry: () => void };
  /** The internet file load from the workspace, which also feeds the map. */
  internet: Load<InternetFile | null> & { retry: () => void };
  fips: string;
  onCounty?: (fips: string) => void;
}

/** Render the per-file provenance and data receipt pane for a storm date. */
export function DataPane({ storm, runTime, reports: reportsProp, power, internet, fips, onCounty }: Props) {
  const [localFips, setLocalFips] = useState(fips);
  const activeFips = onCounty ? fips : localFips;
  const handleCounty = onCounty ?? setLocalFips;
  const keyOf = (file: string) => (runTime ? `data:${runTime}:${file}` : `data:${file}`);
  const swath = useLoad<SwathFile>(keyOf(storm.files.swath), () => fetchJson(storm.files.swath, guardSwath));
  const pairs = useLoad(keyOf(storm.files.pairs), () => fetchJson(storm.files.pairs, guardPairs));
  const warningsFile = storm.files.warnings;
  const warnings = useLoad<WarningsFile | null>(warningsFile === null ? "data:warnings:none" : keyOf(warningsFile), () =>
    warningsFile === null ? Promise.resolve(null) : fetchJson(warningsFile, guardWarnings),
  );
  const zipFile = storm.files.zip_counts;
  const zipCounts = useLoad<ZipCounts | null>(zipFile === null ? "data:zips:none" : keyOf(zipFile), () =>
    zipFile === null ? Promise.resolve(null) : fetchJson(zipFile, guardZipCounts),
  );
  const internalReports = useLoad<ReportsFile | null>(
    reportsProp ? "data:reports:external" : keyOf(storm.files.reports),
    () => (reportsProp ? Promise.resolve(null) : fetchJson(storm.files.reports, guardReports)),
  );
  const reports = reportsProp ?? internalReports;
  const swathReceipt = swath.status === "ready" && swath.data !== null ? swath.data.receipt : null;
  const warningsReceipt = warnings.status === "ready" && warnings.data !== null ? warnings.data.receipt : null;
  const zipReceipt = zipCounts.status === "ready" && zipCounts.data !== null ? zipCounts.data.receipt : null;
  const powerData = power.status === "ready" ? power.data : null;
  const internetData = internet.status === "ready" ? internet.data : null;
  const counties = powerData?.counties ?? internetData?.counties ?? [];
  const files: [string, string | null, Receipt | null][] = [
    ["swath.geojson", storm.files.swath, swathReceipt],
    ["reports.geojson", storm.files.reports, reports.status === "ready" && reports.data ? reports.data.receipt : null],
    ["warnings.geojson", warningsFile, warningsReceipt],
    ["power.json", storm.files.power, powerData?.receipt ?? null],
    ["internet.json", storm.files.internet, internetData?.receipt ?? null],
    ["pairs.json", storm.files.pairs, pairs.status === "ready" ? pairs.data.receipt : null],
    ["zip-counts.json", storm.files.zip_counts, zipReceipt],
  ];
  return (
    <div class="pane-grid">
      <section>
        <h2>Published files</h2>
        {swath.status === "error" ? <ErrorState error={swath.error} onRetry={swath.retry} /> : null}
        {zipCounts.status === "error" ? <ErrorState error={zipCounts.error} onRetry={zipCounts.retry} /> : null}
        <ul class="file-list">
          {files.map(([name, path, receipt]) => (
            <li key={name}>
              <FileItem name={name} path={path || null} receipt={receipt} />
            </li>
          ))}
        </ul>
        <p class="pane-note">
          CLI commands and CSV export live in{" "}
          <Link href={href({ area: "try", tool: "run" })}>Run</Link>.
        </p>
      </section>
      <section>
        <h2>Receipt</h2>
        {pairs.status === "error" ? <ErrorState error={pairs.error} onRetry={pairs.retry} /> : null}
        {pairs.status === "loading" && pairs.showLoading ? <LoadingState file={FILE} shape="text" /> : null}
        {pairs.status === "ready" ? (
          <ReceiptList
            receipt={pairs.data.receipt}
            file={FILE}
            extra={
              <>
                <dt>Report source</dt>
                <dd class="mono">{storm.report_source ?? "none"}</dd>
              </>
            }
          />
        ) : null}
      </section>
      <section class="timeline-numbers">
        <h2>Timeline numbers</h2>
        {warnings.status === "error" ? <ErrorState error={warnings.error} onRetry={warnings.retry} /> : null}
        {reports.status === "error" ? <ErrorState error={reports.error} onRetry={reports.retry} /> : null}
        <TimelineTables
          date={storm.storm_date}
          warnings={warnings.status === "ready" ? warnings.data : null}
          reports={reports.status === "ready" ? reports.data : null}
        />
        {counties.length > 0 ? (
          <div class="data-county-bar">
            <label for="data-county-select">County</label>
            <select
              id="data-county-select"
              value={activeFips}
              onChange={(e) => handleCounty((e.currentTarget as HTMLSelectElement).value)}
            >
              {counties.map((c) => (
                <option key={c.fips} value={c.fips}>
                  {c.name} ({c.fips})
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {power.status === "error" ? <ErrorState error={power.error} onRetry={power.retry} /> : null}
        {powerData === null ? null : <PowerTable date={storm.storm_date} power={powerData} fips={activeFips} />}
        {internet.status === "error" ? <ErrorState error={internet.error} onRetry={internet.retry} /> : null}
        {internetData === null ? null : <InternetTable date={storm.storm_date} internet={internetData} fips={activeFips} />}
      </section>
    </div>
  );
}