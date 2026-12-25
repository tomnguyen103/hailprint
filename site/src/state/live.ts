import { fetchUrlJson } from "../data/fetch";
import { guardLive, guardReports, guardSwath, guardWarnings } from "../data/guard";
import { DataError, type LiveFile, type ReportsFile, type SwathFile, type WarningsFile } from "../data/types";
import { usePolledLoad } from "./index";
import type { Load } from "./load";

const LIVE_URL = "/api/live";
export const LIVE_REFRESH_MS = 120_000;
/** A cold function builds the answer on request, so this one request may take longer. */
export const LIVE_TIMEOUT_MS = 60_000;
/**
 * The CDN serves an answer of this age while it builds the next one.
 * `LIVE_FRESH_S` in src/hailprint/web.py is the pair of this value.
 */
export const LIVE_OLD_MS = 600_000;
export const LIVE_FOLLOW_UP_MS = 10_000;

export interface LiveData {
  now: LiveFile;
  swath: SwathFile | null;
  reports: ReportsFile | null;
  warnings: WarningsFile | null;
  /** One note per failed layer. */
  notes: string[];
}

/** `now` must pass its guard; a layer that fails its guard is null with a note. */
function guardAnswer(value: unknown): LiveData {
  const doc = (value ?? {}) as Record<string, unknown>;
  const now = guardLive(doc["now"]);
  const notes: string[] = [];
  const layer = <T>(part: string, guard: (value: unknown) => T): T | null => {
    try {
      return guard(doc[part]);
    } catch (error) {
      notes.push(`${part}: ${error instanceof DataError ? error.reason : String(error)}`);
      return null;
    }
  };
  return {
    now,
    swath: layer("swath", guardSwath),
    reports: layer("reports", guardReports),
    warnings: layer("warnings", guardWarnings),
    notes,
  };
}

export function loadLive(signal?: AbortSignal): Promise<LiveData> {
  return fetchUrlJson(LIVE_URL, "api/live", guardAnswer, LIVE_TIMEOUT_MS, signal);
}

/**
 * The live view data (`/api/live`), loaded on mount and refreshed every 2 minutes while the
 * tab is visible or when the tab returns to visible. An old answer on mount or on return gets
 * one early refresh. A failed refresh keeps the current data and advances `now`.
 */
export function useLive(): Load<LiveData> & { showLoading: boolean; retry: () => void; now: Date } {
  return usePolledLoad<LiveData>(LIVE_URL, loadLive, LIVE_REFRESH_MS, (d) => d.now.run_time, {
    oldMs: LIVE_OLD_MS,
    delayMs: LIVE_FOLLOW_UP_MS,
  });
}
