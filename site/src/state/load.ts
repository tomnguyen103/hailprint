import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { STALE, clearFetchCache, latest } from "../data/fetch";
import { DataError } from "../data/types";

export type Load<T> =
  | { status: "loading"; data?: undefined; error?: undefined }
  | { status: "ready"; data: T; error?: undefined }
  | { status: "error"; data?: undefined; error: DataError };

/**
 * The data of a load. A new publish loads the file again, and the old data of the same date stays until then.
 * A failed load drops the old data.
 */
export function useHeld<T>(load: Load<T>, date: string): T | null {
  const last = useRef<{ date: string; data: T } | null>(null);
  if (load.status === "ready") last.current = { date, data: load.data };
  if (load.status === "error") last.current = null;
  return last.current?.date === date ? last.current.data : null;
}

export const SHOW_AFTER_MS = 300;
const KEEP_FOR_MS = 500;

/**
 * Load one resource. `key` identifies the request: a key change starts a new request,
 * the latest wins, and an error without a DataError takes `key` as its file name.
 * `showLoading` turns on 300 ms after a request starts and stays on at least 500 ms,
 * so a fast response never flashes the loading state.
 * A render with a new key returns loading before the effect runs.
 * The signal of `start` aborts when the key changes, on retry, and on unmount.
 */
export function useLoad<T>(
  key: string,
  start: (signal?: AbortSignal) => Promise<T>,
): Load<T> & { showLoading: boolean; retry: () => void } {
  const [state, setState] = useState<{ key: string; load: Load<T> }>({ key, load: { status: "loading" } });
  const [showLoading, setShowLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lastAttemptRef = useRef(0);
  const run = useRef(latest<T>());
  const startRef = useRef(start);
  startRef.current = start;

  useEffect(() => {
    let live = true;
    let shownAt = 0;
    let settleTimer: number | null = null;
    if (attempt > lastAttemptRef.current) {
      lastAttemptRef.current = attempt;
      clearFetchCache();
    }
    setState({ key, load: { status: "loading" } });
    setShowLoading(false);
    const show = window.setTimeout(() => {
      shownAt = Date.now();
      setShowLoading(true);
    }, SHOW_AFTER_MS);
    const settle = (next: Load<T>) => {
      if (!live) return;
      window.clearTimeout(show);
      const wait = shownAt === 0 ? 0 : Math.max(0, KEEP_FOR_MS - (Date.now() - shownAt));
      const apply = () => {
        settleTimer = null;
        if (!live) return;
        setShowLoading(false);
        setState({ key, load: next });
      };
      if (wait === 0) {
        apply();
      } else {
        settleTimer = window.setTimeout(apply, wait);
      }
    };
    const reader = new AbortController();
    run
      .current(() => startRef.current(reader.signal))
      .then((value) => {
        if (value !== STALE) settle({ status: "ready", data: value });
      })
      .catch((error: unknown) => {
        const typed =
          error instanceof DataError ? error : new DataError(key, error instanceof Error ? error.message : String(error));
        settle({ status: "error", error: typed });
      });
    return () => {
      live = false;
      reader.abort();
      window.clearTimeout(show);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, [key, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const load: Load<T> = state.key === key ? state.load : { status: "loading" };
  return { ...load, showLoading: state.key === key ? showLoading : false, retry };
}
