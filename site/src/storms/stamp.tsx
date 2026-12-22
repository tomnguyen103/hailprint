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

function StampCopyButton({ storm, receipt }: { storm: Storm; receipt: Receipt }) {
  const [copiedDate, setCopiedDate] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stormDateRef = useRef(storm.storm_date);
  stormDateRef.current = storm.storm_date;
  useEffect(() => {
    clearTimeout(timer.current);
    setCopiedDate(null);
    return () => clearTimeout(timer.current);
  }, [storm.storm_date]);

  const copied = copiedDate === storm.storm_date;
  const copyFieldNote = () => {
    const targetDate = storm.storm_date;
    const text = formatStormFieldNote(storm, receipt);
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(text)
        .then(() => {
          if (stormDateRef.current !== targetDate) return;
          clearTimeout(timer.current);
          setCopiedDate(targetDate);
          timer.current = setTimeout(() => setCopiedDate(null), COPIED_MS);
        })
        .catch(() => {});
    }
  };

  return (
    <>
      <button type="button" class="button button-small stamp-copy" onClick={copyFieldNote}>
        {copied ? "Copied" : "Copy field note"}
      </button>
      <span class="visually-hidden" aria-live="polite">
        {copied ? "Copied" : ""}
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
  const label = `Storm window 12Z to 12Z, reports in ${hours.length} of ${CELLS} hours${marked === null ? "" : `, map time in the ${HOUR_LABELS[marked]} hour`}`;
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
        {reportCountText(storm.report_count)}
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
      <span class="visually-hidden">{times.map(cellFor).filter((c) => c !== null).length} reports placed</span>
    </div>
  );
}
