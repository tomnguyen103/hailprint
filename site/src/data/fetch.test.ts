import { afterEach, expect, it, vi } from "vitest";
import {
  DATA_BASE,
  FETCH_TIMEOUT_MS,
  MAX_IN_FLIGHT,
  STALE,
  clearFetchCache,
  fetchJson,
  fetchUrlJson,
  latest,
  normalizeBase,
  resolveDataBase,
  setFetch,
  setFetchCacheScope,
} from "./fetch";
import { DataError } from "./types";

afterEach(() => setFetch(null));

function response(status: number, body: string): Response {
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

it("normalizes a data base URL so it ends with a single slash", () => {
  expect(normalizeBase("/data/")).toBe("/data/");
  expect(normalizeBase("/data")).toBe("/data/");
  expect(normalizeBase("https://example.supabase.co/storage/v1/object/public/hailprint-public")).toBe(
    "https://example.supabase.co/storage/v1/object/public/hailprint-public/",
  );
  expect(normalizeBase("https://example.supabase.co/storage/v1/object/public/hailprint-public/")).toBe(
    "https://example.supabase.co/storage/v1/object/public/hailprint-public/",
  );
  expect(resolveDataBase(undefined)).toBe("/data/");
  expect(resolveDataBase("https://bucket.example/public")).toBe("https://bucket.example/public/");
  expect(DATA_BASE).toBe(resolveDataBase(import.meta.env.VITE_DATA_BASE));
});

it("throws DataError with the file name on a 404", async () => {
  setFetch(async () => response(404, "nope"));
  const promise = fetchJson("storms/2019-01-01/pairs.json", (v) => v);
  await expect(promise).rejects.toBeInstanceOf(DataError);
  await expect(promise).rejects.toThrow(/pairs\.json: HTTP 404/);
});

it("throws DataError when the body is not JSON", async () => {
  setFetch(async () => response(200, "{oops"));
  await expect(fetchJson("storms.json", (v) => v)).rejects.toThrow(/storms\.json: .*JSON/);
});

it("passes the parsed body through the guard", async () => {
  setFetch(async (input) => {
    expect(String(input)).toBe(`${DATA_BASE}storms.json`);
    return response(200, JSON.stringify({ n: 1 }));
  });
  await expect(fetchJson("storms.json", (v) => (v as { n: number }).n)).resolves.toBe(1);
});

it("fetches from the site root when the base is empty", async () => {
  setFetch(async (input) => {
    expect(String(input)).toBe("/county.geojson");
    return response(200, "{}");
  });
  await expect(fetchJson("/county.geojson", (v) => v, "")).resolves.toEqual({});
});


it("lets the latest request win across two overlapping calls", async () => {
  const run = latest<string>();
  const slow = new Promise<string>((resolve) => setTimeout(() => resolve("first"), 30));
  const fast = new Promise<string>((resolve) => setTimeout(() => resolve("second"), 5));
  const a = run(() => slow);
  const b = run(() => fast);
  expect(await b).toBe("second");
  expect(await a).toBe(STALE);
});

it("drops the error of a stale request", async () => {
  const run = latest<string>();
  const a = run(() => Promise.reject(new Error("old")));
  const b = run(() => Promise.resolve("new"));
  expect(await a).toBe(STALE);
  expect(await b).toBe("new");
});

it("aborts a hung request after FETCH_TIMEOUT_MS and throws DataError", async () => {
  vi.useFakeTimers();
  try {
    expect(FETCH_TIMEOUT_MS).toBe(15_000);
    setFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        }),
    );
    const pending = fetchJson("storms.json", (v) => v);
    const assertion = expect(pending).rejects.toThrow(/storms\.json: timed out after 15 s/);
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS);
    await assertion;
  } finally {
    vi.useRealTimers();
  }
});

it("reports a body-read abort from FETCH_TIMEOUT_MS as a timeout instead of invalid JSON", async () => {
  vi.useFakeTimers();
  try {
    setFetch(async (_input, init) => ({
      ok: true,
      status: 200,
      json: () =>
        new Promise<unknown>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        }),
    } as Response));
    const pending = fetchJson("storms.json", (v) => v);
    const assertion = expect(pending).rejects.toThrow(/storms\.json: timed out after 15 s/);
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS);
    await assertion;
  } finally {
    vi.useRealTimers();
  }
});




it("waits for the given timeout instead of the default one (US-02.5)", async () => {
  vi.useFakeTimers();
  try {
    let aborted = false;
    setFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        }),
    );
    const pending = fetchUrlJson("/api/live", "api/live", (v) => v, 60_000);
    const assertion = expect(pending).rejects.toThrow(/api\/live: timed out after 60 s/);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  } finally {
    vi.useRealTimers();
  }
});

it("rejects a response whose Content-Length header exceeds MAX_JSON_BYTES", async () => {
  setFetch(
    async () =>
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "content-length": String(16 * 1024 * 1024 + 1) },
      }),
  );
  await expect(fetchJson("storms.json", (v) => v)).rejects.toThrow(/storms\.json: response exceeds 16 MiB/);
});

it("cancels and rejects a chunked stream without Content-Length once read bytes exceed MAX_JSON_BYTES", async () => {
  let cancelled = false;
  const chunk = new Uint8Array(9 * 1024 * 1024);
  let reads = 0;
  setFetch(async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: {
      getReader: () => ({
        read: async () => {
          reads += 1;
          return reads <= 2 ? { done: false, value: chunk } : { done: true, value: undefined };
        },
        cancel: async () => {
          cancelled = true;
        },
      }),
    },
  } as unknown as Response));
  await expect(fetchJson("storms.json", (v) => v)).rejects.toThrow(/storms\.json: response exceeds 16 MiB/);
  expect(cancelled).toBe(true);
});

it("caps concurrent requests at MAX_IN_FLIGHT in FIFO order and resolves all 20", async () => {
  expect(MAX_IN_FLIGHT).toBe(6);
  let active = 0;
  let peak = 0;
  const startedOrder: string[] = [];
  const gates: Array<() => void> = [];
  setFetch((input) => {
    active += 1;
    if (active > peak) peak = active;
    startedOrder.push(String(input));
    return new Promise<Response>((resolve) => {
      gates.push(() => {
        active -= 1;
        resolve(response(200, JSON.stringify({ url: input })));
      });
    });
  });

  const urls = Array.from({ length: 20 }, (_, i) => `/item-${i}.json`);
  const promises = urls.map((u) => fetchUrlJson(u, u, (v) => (v as { url: string }).url));

  await Promise.resolve();
  expect(active).toBe(6);
  expect(peak).toBe(6);
  expect(startedOrder).toEqual(urls.slice(0, 6));

  while (gates.length > 0) {
    const release = gates.shift()!;
    release();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  const results = await Promise.all(promises);
  expect(results).toEqual(urls);
  expect(peak).toBe(6);
  expect(startedOrder).toEqual(urls);
});

it("starts the 15 s timeout only when a queued request acquires a slot", async () => {
  vi.useFakeTimers();
  try {
    const gates: Array<() => void> = [];
    setFetch((input, init) => {
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
        gates.push(() => resolve(response(200, JSON.stringify({ url: input }))));
      });
    });

    const firstSix = Array.from({ length: 6 }, (_, i) =>
      fetchUrlJson(`/slot-${i}.json`, `slot-${i}`, (v) => v),
    );
    const rejectedChecks = firstSix.slice(1).map((p) => expect(p).rejects.toThrow(/timed out/));
    const seventh = fetchUrlJson("/queued.json", "queued.json", (v) => (v as { url: string }).url);

    await vi.advanceTimersByTimeAsync(10_000);
    gates[0]!();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gates.length).toBe(7);
    gates[6]!();
    await expect(seventh).resolves.toBe("/queued.json");
    await Promise.all(rejectedChecks);
    await expect(firstSix[0]).resolves.toEqual({ url: "/slot-0.json" });
  } finally {
    vi.useRealTimers();
  }
});

it("frees the slot on network rejection, HTTP error, and guard throw so queued requests proceed", async () => {
  let call = 0;
  setFetch(async (input) => {
    call += 1;
    if (call === 1) throw new Error("boom");
    if (call === 2) return response(500, "err");
    return response(200, JSON.stringify({ url: input }));
  });

  const p1 = fetchUrlJson("/a.json", "a.json", (v) => v);
  const p2 = fetchUrlJson("/b.json", "b.json", (v) => v);
  const p3 = fetchUrlJson("/c.json", "c.json", () => {
    throw new DataError("c.json", "bad guard");
  });
  const rest = Array.from({ length: 6 }, (_, i) =>
    fetchUrlJson(`/ok-${i}.json`, `ok-${i}.json`, (v) => (v as { url: string }).url),
  );

  await expect(p1).rejects.toThrow(/a\.json: network error/);
  await expect(p2).rejects.toThrow(/b\.json: HTTP 500/);
  await expect(p3).rejects.toThrow(/c\.json: bad guard/);
  await expect(Promise.all(rest)).resolves.toEqual(
    Array.from({ length: 6 }, (_, i) => `/ok-${i}.json`),
  );
});

it("frees slots when 6 hung requests time out so queued requests start after each abort", async () => {
  vi.useFakeTimers();
  try {
    let call = 0;
    setFetch((input, init) => {
      call += 1;
      if (call <= 6) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      }
      return Promise.resolve(response(200, JSON.stringify({ url: input })));
    });

    const hung = Array.from({ length: 6 }, (_, i) =>
      fetchUrlJson(`/hung-${i}.json`, `hung-${i}.json`, (v) => v),
    );
    const queued = Array.from({ length: 3 }, (_, i) =>
      fetchUrlJson(`/after-${i}.json`, `after-${i}.json`, (v) => (v as { url: string }).url),
    );

    const hungAssertions = hung.map((p) => expect(p).rejects.toThrow(/timed out/));
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS);
    await Promise.all(hungAssertions);
    await expect(Promise.all(queued)).resolves.toEqual([
      "/after-0.json",
      "/after-1.json",
      "/after-2.json",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("caches immutable storm JSON per (guard, url), evicts rejections, and respects scope and clearFetchCache (US-03.1, US-03.4, US-03.5)", async () => {
  let calls = 0;
  setFetch(async () => {
    calls += 1;
    return response(200, JSON.stringify({ seq: calls }));
  });
  const guardA = (v: unknown) => (v as { seq: number }).seq;
  const guardB = (v: unknown) => `b:${(v as { seq: number }).seq}`;

  // Concurrent calls with the same guard share one in-flight request
  const [a, b] = await Promise.all([
    fetchJson("storms/2024-05-28/pairs.json", guardA),
    fetchJson("storms/2024-05-28/pairs.json", guardA),
  ]);
  expect(a).toBe(1);
  expect(b).toBe(1);
  expect(calls).toBe(1);

  // Subsequent tab-switch read reuses cache for the same guard
  expect(await fetchJson("storms/2024-05-28/pairs.json", guardA)).toBe(1);
  expect(calls).toBe(1);

  // Different guard on the same URL never bypasses validation or reuses another guard's result
  expect(await fetchJson("storms/2024-05-28/pairs.json", guardB)).toBe("b:2");
  expect(calls).toBe(2);

  // Empty scope is ignored and keeps cached entries intact
  setFetchCacheScope("");
  expect(await fetchJson("storms/2024-05-28/pairs.json", guardA)).toBe(1);
  expect(calls).toBe(2);

  // Adopting a non-null scope after unscoped reads evicts pre-scope cached entries
  setFetchCacheScope("2026-11-18T12:00:00Z");
  expect(await fetchJson("storms/2024-05-28/pairs.json", guardA)).toBe(3);
  expect(calls).toBe(3);

  // Identical scope keeps cache intact
  setFetchCacheScope("2026-11-18T12:00:00Z");
  expect(await fetchJson("storms/2024-05-28/pairs.json", guardA)).toBe(3);
  expect(calls).toBe(3);

  // Advancing run_time scope invalidates cache
  setFetchCacheScope("2026-11-18T13:00:00Z");
  expect(await fetchJson("storms/2024-05-28/pairs.json", guardA)).toBe(4);
  expect(calls).toBe(4);

  // After clearFetchCache(), the next read and the next scope change each hit the network.
  clearFetchCache();
  expect(await fetchJson("storms/2024-05-28/pairs.json", guardA)).toBe(5);
  expect(calls).toBe(5);
  setFetchCacheScope("2026-11-18T14:00:00Z");
  expect(await fetchJson("storms/2024-05-28/pairs.json", guardA)).toBe(6);
  expect(calls).toBe(6);

  // Mutable top-level storms.json is never cached
  expect(await fetchJson("storms.json", guardA)).toBe(7);
  expect(await fetchJson("storms.json", guardA)).toBe(8);
  expect(calls).toBe(8);

  // Failed storm fetch is evicted immediately so retry fetches fresh
  clearFetchCache();
  let failOnce = true;
  setFetch(async () => {
    calls += 1;
    if (failOnce) {
      failOnce = false;
      return response(503, "down");
    }
    return response(200, JSON.stringify({ ok: true }));
  });
  const identity = (v: unknown) => v;
  await expect(fetchJson("storms/2024-05-28/swath.geojson", identity)).rejects.toThrow(/HTTP 503/);
  await expect(fetchJson("storms/2024-05-28/swath.geojson", identity)).resolves.toEqual({ ok: true });
});

it("evicts an unscoped entry when a scope is adopted after clearFetchCache()", async () => {
  // a fresh module instance starts with a null scope; the earlier tests leave a scope set
  vi.resetModules();
  const fresh = await import("./fetch");
  let calls = 0;
  fresh.setFetch(async () => {
    calls += 1;
    return response(200, JSON.stringify({ seq: calls }));
  });
  const guard = (v: unknown) => (v as { seq: number }).seq;
  try {
    fresh.clearFetchCache();
    expect(await fresh.fetchJson("storms/2024-05-28/swath.geojson", guard)).toBe(1);
    fresh.setFetchCacheScope("2026-11-18T15:00:00Z");
    expect(await fresh.fetchJson("storms/2024-05-28/swath.geojson", guard)).toBe(2);
    expect(calls).toBe(2);
  } finally {
    fresh.setFetch(null);
  }
});

it("reports a body read that fails as a network error, not as bad JSON (S-05)", async () => {
  setFetch(async () => ({ ok: true, status: 200, text: () => Promise.reject(new TypeError("connection reset")) }) as unknown as Response);
  await expect(fetchJson("storms.json", (v) => v)).rejects.toThrow(/storms\.json: network error, TypeError: connection reset/);
});

/** A fetch that records each URL and signal and answers only when the test says so. */
function heldFetch() {
  const calls: { url: string; signal: AbortSignal; answer: () => void }[] = [];
  setFetch(
    (input, init) =>
      new Promise<Response>((resolve, reject) => {
        const signal = init!.signal!;
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        calls.push({ url: String(input), signal, answer: () => resolve(response(200, "{}")) });
      }),
  );
  return calls;
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it("drops the queued and the running requests of a caller that left (S-01)", async () => {
  const calls = heldFetch();
  const reader = new AbortController();
  const gone = Array.from({ length: 8 }, (_, i) =>
    fetchUrlJson(`/gone-${i}.json`, "gone", (v) => v, FETCH_TIMEOUT_MS, reader.signal).catch((e: Error) => e.name),
  );
  const live = fetchUrlJson("/api/live", "api/live", (v) => v);
  await settle();
  expect(calls).toHaveLength(MAX_IN_FLIGHT);
  reader.abort();
  await settle();
  expect(calls.map((c) => c.url).slice(MAX_IN_FLIGHT)).toEqual(["/api/live"]);
  calls[MAX_IN_FLIGHT]!.answer();
  await expect(live).resolves.toEqual({});
  expect(await Promise.all(gone)).toEqual(Array(8).fill("AbortError"));
});

it("aborts a shared storm request only when its last caller leaves, then fetches it again (S-01)", async () => {
  const calls = heldFetch();
  const path = "storms/2024-05-28/pairs.json";
  const guard = (v: unknown) => v;
  const first = new AbortController();
  const second = new AbortController();
  const a = fetchJson(path, guard, DATA_BASE, first.signal);
  const b = fetchJson(path, guard, DATA_BASE, second.signal);
  a.catch(() => {});
  b.catch(() => {});
  await settle();
  first.abort();
  expect(calls[0]!.signal.aborted).toBe(false);
  second.abort();
  expect(calls[0]!.signal.aborted).toBe(true);
  const again = fetchJson(path, guard);
  await settle();
  expect(calls).toHaveLength(2);
  calls[1]!.answer();
  await expect(again).resolves.toEqual({});
});

it("adds the run time to a storm URL once the index gave one (S-02)", async () => {
  const urls: string[] = [];
  setFetch(async (input) => {
    urls.push(String(input));
    return response(200, "{}");
  });
  setFetchCacheScope("2026-12-24T01:02:03Z");
  await fetchJson("storms/2024-05-28/swath.geojson", (v) => v);
  await fetchJson("storms.json", (v) => v);
  expect(urls).toEqual([
    `${DATA_BASE}storms/2024-05-28/swath.geojson?v=2026-12-24T01%3A02%3A03Z`,
    `${DATA_BASE}storms.json`,
  ]);
});

it("starts no request for a caller that left after it got a slot", async () => {
  const calls = heldFetch();
  const reader = new AbortController();
  // the guard of the first request runs after its slot passed on and before the waiter resumes
  const first = fetchUrlJson("/0.json", "0", () => reader.abort());
  for (let i = 1; i < MAX_IN_FLIGHT; i++) void fetchUrlJson(`/${i}.json`, "held", (v) => v);
  const gone = fetchUrlJson("/gone.json", "gone", (v) => v, FETCH_TIMEOUT_MS, reader.signal).catch((e: Error) => e.name);
  await settle();
  calls[0]!.answer();
  await first;
  await expect(gone).resolves.toBe("AbortError");
  expect(calls.map((c) => c.url)).not.toContain("/gone.json");
  // the slot is free again
  void fetchUrlJson("/next.json", "next", (v) => v);
  await settle();
  expect(calls.at(-1)!.url).toBe("/next.json");
  for (const call of calls.slice(1)) call.answer();
  await settle();
});
