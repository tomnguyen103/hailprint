import { useEffect, useRef, useState } from "preact/hooks";
import type { Receipt, ReportsFile, Storm } from "../data/types";
import { formatInches, reportCountText } from "../format";
import { ReceiptChip } from "../shell/receipt-chip";
import { CELLS, cellFor, cells, formatStormFieldNote } from "../stamp";
import type { Load } from "../state/load";
import { STEPS_PER_HOUR } from "../time/step";
import { objectForSize } from "./select";

const COPIED_MS = 2000;

interface Props {
  storm: Storm;
  reports: Load<ReportsFile>;
  /** The map step; null off the map tab, where no cell is marked. */
  step: number | null;
  indexReceipt: Receipt;
  datesOpen?: boolean;
  onOpenDates: () => void;
}

const HOUR_LABELS = Array.from({ length: CELLS }, (_, i) => `${String((i + 12) % 24).padStart(2, "0")}Z`);

/** The stamp cell that holds a map step; null once the step is past the 24-cell storm window. */
export function sliderCell(step: number): number | null {
  return step < CELLS * STEPS_PER_HOUR ? Math.floor(step / STEPS_PER_HOUR) : null;
}

/** `Stamp` keys this button by storm date, so a new date starts with no copy result. */
function StampCopyButton({ storm, receipt }: { storm: Storm; receipt: Receipt }) {
  const [shown, setShown] = useState<"Copied" | "Copy failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copyFieldNote = async () => {
    let text: "Copied" | "Copy failed" = "Copied";
    try {
      await navigator.clipboard.writeText(formatStormFieldNote(storm, receipt));
    } catch {
      text = "Copy failed";
    }
    clearTimeout(timer.current);
    setShown(text);
    timer.current = setTimeout(() => setShown(null), COPIED_MS);
  };

  return (
    <>
      <button type="button" class="button button-small stamp-copy" onClick={() => void copyFieldNote()}>
        {shown ?? "Copy field note"}
      </button>
      <span class="visually-hidden" aria-live="polite">
        {shown ?? ""}
      </span>
    </>
  );
}

/** Storm date in mono, the 24-cell 12Z-to-12Z bar, the report count, and the max size. */
export function Stamp({ storm, reports, step, indexReceipt, datesOpen = false, onOpenDates }: Props) {
  const times = reports.status === "ready" ? reports.data.features.map((f) => f.properties.time) : [];
  const filled = cells(times);
  const hours = HOUR_LABELS.filter((_, i) => filled[i]);
  const marked = step === null ? null : sliderCell(step);
  const coverage =
    reports.status === "ready"
      ? `reports within 50 km of Harris County in ${hours.length} of ${CELLS} hours`
      : reports.status === "error"
        ? "report hours not available"
        : "report hours loading";
  const label = `Storm window 12Z to 12Z, ${coverage}${marked === null ? "" : `, map time in the ${HOUR_LABELS[marked]} hour`}`;
  return (
    <div class="stamp">
      <button
        type="button"
        class="stamp-date stamp-date-button mono"
        aria-expanded={datesOpen}
        aria-controls="storms-scope"
        onClick={onOpenDates}
      >
        <span>{storm.storm_date}</span>
        <span class="stamp-date-chevron" aria-hidden="true" />
      </button>
      <span class="stamp-date stamp-date-text mono">{storm.storm_date}</span>
      <div class="stamp-bar" role="img" aria-label={label}>
        {filled.map((on, i) => (
          <span key={i} class="stamp-cell" data-on={on} data-slider={i === marked} />
        ))}
      </div>
      <ul class="visually-hidden">
        {hours.map((h) => (
          <li key={h}>{h}</li>
        ))}
      </ul>
      <span class="stamp-fact">
        {reports.status === "ready" ? (
          <>
            <span class="mono">{hours.length}</span> of {CELLS} hours with a report within 50 km
          </>
        ) : reports.status === "error" ? (
          "report hours not available"
        ) : (
          "report hours loading"
        )}
      </span>
      <span class="stamp-fact">
        Harris County: {reportCountText(storm.report_count)}
      </span>
      <span class="stamp-fact">
        {storm.max_size_in === null ? (
          "no report size"
        ) : (
          <>
            max <span class="mono">{formatInches(storm.max_size_in)}</span>, {objectForSize(storm.max_size_in)}
          </>
        )}
      </span>
      <ReceiptChip receipt={indexReceipt} file="storms.json" />
      <StampCopyButton key={storm.storm_date} storm={storm} receipt={indexReceipt} />
      {reports.status === "ready" ? (
        <span class="visually-hidden">{reportCountText(times.map(cellFor).filter((c) => c !== null).length)} placed, within 50 km of Harris County</span>
      ) : null}
    </div>
  );
}
