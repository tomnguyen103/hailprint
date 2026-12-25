// One fetch path for every published file. A non-2xx status, a body that is not JSON,
// and a failed guard each become a DataError that names the file.
import { DataError } from "./types";

export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_JSON_BYTES = 16 * 1024 * 1024;
export const MAX_IN_FLIGHT = 6;

// shortcut: fetch limiter is global, not per origin, upgrade when an external origin stalls site data
let inFlight = 0;
const waitQueue: Array<() => void> = [];

/** Wait for a free slot; a caller that leaves gives up its place in the queue. */
function waitForSlot(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const take = () => {
      signal?.removeEventListener("abort", leave);
      resolve();
    };
    const leave = () => {
      waitQueue.splice(waitQueue.indexOf(take), 1);
      reject(signal!.reason);
    };
    waitQueue.push(take);
    signal?.addEventListener("abort", leave, { once: true });
  });
}

function releaseSlot(): void {
  const next = waitQueue.shift();
  if (next) {
    next();
  } else {
    inFlight -= 1;
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

let impl: Fetch | null = null;

interface Entry {
  promise: Promise<unknown>;
  /** Callers that still want the answer. A caller without a signal never leaves. */
  readers: number;
  controller: AbortController;
  settled: boolean;
}

// shortcut: In-memory fetchJson cache holds storm JSON for one index.run_time; upgrade to LRU cap if published archive exceeds 200 storms.
let responseCache = new WeakMap<object, Map<string, Entry>>();
let cacheScope: string | null = null;

function cacheForGuard(guard: (value: unknown) => unknown): Map<string, Entry> {
  let byUrl = responseCache.get(guard);
  if (byUrl === undefined) {
    byUrl = new Map<string, Entry>();
    responseCache.set(guard, byUrl);
  }
  return byUrl;
}

/** Clear all cached storm JSON responses (used on retry and in tests); the run_time scope stays. */
export function clearFetchCache(): void {
  responseCache = new WeakMap();
}

/** Invalidate cached storm JSON responses whenever the active publish `run_time` scope changes. */
export function setFetchCacheScope(scope: string): void {
  if (!scope) return;
  if (cacheScope !== scope) {
    responseCache = new WeakMap();
  }
  cacheScope = scope;
}

/** Tests and the dev harness inject a fake fetch; null restores the global one. */
export function setFetch(next: Fetch | null): void {
  impl = next;
  clearFetchCache();
}

export function normalizeBase(base: string): string {
  return base.endsWith("/") ? base : `${base}/`;
}

export function resolveDataBase(envBase: string | undefined): string {
  return normalizeBase(envBase ?? "/data/");
}

export const DATA_BASE = resolveDataBase(import.meta.env.VITE_DATA_BASE);

/**
 * Fetch `url` with a timeout of `timeoutMs` (15 s by default), map network/HTTP/JSON errors to `DataError(label, ...)`, and validate with `guard`.
 * An abort of `signal` rejects with its reason, not with a DataError.
 */
export async function fetchUrlJson<T>(
  url: string,
  label: string,
  guard: (value: unknown) => T,
  timeoutMs = FETCH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const run = impl ?? fetch;
  if (inFlight < MAX_IN_FLIGHT) {
    inFlight += 1;
  } else {
    await waitForSlot(signal);
    // the abort can fire after the slot passed on and before this line runs
    if (signal?.aborted) {
      releaseSlot();
      throw signal.reason;
    }
  }
  const controller = new AbortController();
  const leave = () => controller.abort();
  signal?.addEventListener("abort", leave, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const lost = (error: unknown) => {
    signal?.throwIfAborted();
    return new DataError(label, timedOut ? `timed out after ${timeoutMs / 1000} s` : `network error, ${String(error)}`);
  };
  let body: unknown;
  try {
    let response: Response;
    try {
      response = await run(url, { signal: controller.signal });
    } catch (error) {
      throw lost(error);
    }
    if (!response.ok) throw new DataError(label, `HTTP ${response.status}`);
    const len = response.headers?.get?.("content-length");
    if (len && Number(len) > MAX_JSON_BYTES) throw new DataError(label, "response exceeds 16 MiB");
    try {
      if (typeof response.body?.getReader === "function") {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const parts: string[] = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_JSON_BYTES) {
            await reader.cancel().catch(() => {});
            throw new DataError(label, "response exceeds 16 MiB");
          }
          parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
        body = JSON.parse(parts.join(""));
      } else if (typeof response.text === "function") {
        const text = await response.text();
        if (text.length > MAX_JSON_BYTES) throw new DataError(label, "response exceeds 16 MiB");
        body = JSON.parse(text);
      } else {
        body = await response.json();
      }
    } catch (error) {
      if (error instanceof DataError) throw error;
      // only a parse failure is a SyntaxError; all else is a lost read
      if (error instanceof SyntaxError && !controller.signal.aborted) throw new DataError(label, "body is not JSON");
      throw lost(error);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", leave);
    releaseSlot();
  }
  return guard(body);
}

/**
 * Fetch `<base><path>` and pass the parsed body through `guard`. Immutable `storms/` payloads cache per `(guard, url)` within one `run_time` scope.
 * A cached request aborts only when the last caller that gave a `signal` leaves and no other caller holds it.
 */
export function fetchJson<T>(
  path: string,
  guard: (value: unknown) => T,
  base = DATA_BASE,
  signal?: AbortSignal,
): Promise<T> {
  const file = path.slice(path.lastIndexOf("/") + 1);
  if (!path.startsWith("storms/")) return fetchUrlJson(base + path, file, guard, FETCH_TIMEOUT_MS, signal);
  if (signal?.aborted) return Promise.reject(signal.reason);
  // the run time in the URL passes by a copy of the old publish in the HTTP cache
  const url = base + path + (cacheScope === null ? "" : `?v=${encodeURIComponent(cacheScope)}`);
  const byUrl = cacheForGuard(guard);
  let entry = byUrl.get(url);
  if (entry === undefined) {
    const controller = new AbortController();
    const promise = fetchUrlJson(url, file, guard, FETCH_TIMEOUT_MS, controller.signal);
    const made: Entry = { promise, controller, readers: 0, settled: false };
    byUrl.set(url, made);
    void promise.then(
      () => {
        made.settled = true;
      },
      () => {
        if (byUrl.get(url) === made) byUrl.delete(url);
      },
    );
    entry = made;
  }
  const held = entry;
  held.readers += 1;
  signal?.addEventListener(
    "abort",
    () => {
      held.readers -= 1;
      if (held.readers > 0 || held.settled) return;
      if (byUrl.get(url) === held) byUrl.delete(url);
      held.controller.abort();
    },
    { once: true },
  );
  return held.promise as Promise<T>;
}

export const STALE: unique symbol = Symbol("stale");

/**
 * Latest-wins token. Each call starts a request; a request that finishes after a newer
 * one started resolves to STALE, and its error is dropped.
 */
export function latest<T>(): (start: () => Promise<T>) => Promise<T | typeof STALE> {
  let token = 0;
  return async (start) => {
    const mine = ++token;
    try {
      const value = await start();
      return mine === token ? value : STALE;
    } catch (error) {
      if (mine === token) throw error;
      return STALE;
    }
  };
}
