import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFetch } from "../data/fetch";
import { ageMinutes, freshness } from "../live/freshness";
import { LIVE_FOLLOW_UP_MS, LIVE_OLD_MS, LIVE_REFRESH_MS, LIVE_TIMEOUT_MS, type LiveData, useLive } from "./live";

type Doc = Record<"now" | "swath" | "reports" | "warnings", Record<string, unknown>>;

/** The hail answer of `/api/live`, with `change` applied to a fresh copy. */
function document_(change: (doc: Doc) => void = () => {}): Doc {
  const doc = JSON.parse(
    readFileSync(fileURLToPath(new URL("../live/fixtures/hail.json", import.meta.url)), "utf8"),
  ) as Doc;
  change(doc);
  return doc;
}

const ranAt = (time: string) => () => jsonResponse(document_((doc) => (doc.now["run_time"] = time)));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("useLive", () => {
  let visibilityState: "visible" | "hidden";
  let listeners: Map<string, Set<() => void>>;
  let host: HTMLElement;
  let urls: string[];
  let answer: (call: number, init?: RequestInit) => Response | Promise<Response>;
  let states: { status: string; error: Error | undefined; data: LiveData | undefined; showLoading: boolean; now: Date }[];

  function Probe() {
    const live = useLive();
    states.push({ status: live.status, error: live.error, data: live.data, showLoading: live.showLoading, now: live.now });
    return null;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    visibilityState = "visible";
    listeners = new Map();
    urls = [];
    states = [];
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type: string, fn: () => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
    });
    vi.stubGlobal("window", {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: number) => clearTimeout(id),
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (id: number) => clearInterval(id),
    });
    host = { firstChild: null, childNodes: [], namespaceURI: "http://www.w3.org/1999/xhtml" } as unknown as HTMLElement;
    // two minutes after the fixture run, so no early refresh starts unless a test moves the clock
    vi.setSystemTime(new Date("2024-05-29T12:16:00Z"));
    answer = () => jsonResponse(document_());
    setFetch(async (url, init) => {
      urls.push(String(url));
      return answer(urls.length, init);
    });
  });

  afterEach(() => {
    setFetch(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(10)));
  const emitVisibility = () => {
    for (const fn of listeners.get("visibilitychange") ?? []) fn();
  };

  const mount = async () => {
    await act(() => render(h(Probe, null), host));
    await settle();
  };
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const last = () => states.at(-1)!;

  it("makes one request to /api/live and reads every part from it (US-02.1)", async () => {
    await mount();

    expect(urls).toEqual(["/api/live"]);
    expect(last().status).toBe("ready");
    expect(last().data?.now.run_time).toBe("2024-05-29T12:14:00Z");
    expect(last().data?.swath?.features).toHaveLength(6);
    expect(last().data?.reports?.features).toHaveLength(10);
    expect(last().data?.warnings?.features).toHaveLength(5);
    expect(last().data?.notes).toEqual([]);
  });

  it("refreshes every 2 min while visible, pauses while hidden, and refreshes on return", async () => {
    expect(LIVE_REFRESH_MS).toBe(120_000);
    answer = (call) => ranAt(`2024-05-29T12:${14 + call}:00Z`)();
    await mount();
    expect(last().data?.now.run_time).toBe("2024-05-29T12:15:00Z");

    await pass(LIVE_REFRESH_MS);
    expect(last().data?.now.run_time).toBe("2024-05-29T12:16:00Z");

    visibilityState = "hidden";
    await act(async () => emitVisibility());
    const before = urls.length;
    await pass(LIVE_REFRESH_MS * 3);
    expect(urls.length).toBe(before);

    visibilityState = "visible";
    await act(async () => emitVisibility());
    await settle();
    expect(last().data?.now.run_time).toBe("2024-05-29T12:17:00Z");
    expect(states.some((s) => s.showLoading)).toBe(false);
  });

  it("keeps the shown data when a refresh fails and advances now into aging and stale (US-02.5)", async () => {
    vi.setSystemTime(new Date("2024-05-29T12:14:00Z"));
    await mount();
    expect(freshness(last().data!.now.run_time, last().now)).toBe("fresh");

    answer = () => jsonResponse({ error: "live data is not available" }, 502);

    await pass(LIVE_REFRESH_MS * 10);
    expect(last().status).toBe("ready");
    expect(last().data?.now.run_time).toBe("2024-05-29T12:14:00Z");
    expect(ageMinutes(last().data!.now.run_time, last().now)).toBe(20);
    expect(freshness(last().data!.now.run_time, last().now)).toBe("aging");

    await pass(LIVE_REFRESH_MS * 20);
    expect(ageMinutes(last().data!.now.run_time, last().now)).toBe(60);
    expect(freshness(last().data!.now.run_time, last().now)).toBe("stale");
  });

  it("replaces the data on refresh: a failed layer is null with its note", async () => {
    await mount();

    answer = () =>
      jsonResponse(
        document_((doc) => {
          doc.now["run_time"] = "2024-05-29T12:16:00Z";
          doc.swath["features"] = "no";
        }),
      );
    await pass(LIVE_REFRESH_MS);

    expect(last().data?.now.run_time).toBe("2024-05-29T12:16:00Z");
    expect(last().data?.swath).toBeNull();
    expect(last().data?.notes).toHaveLength(1);
    expect(last().data?.notes[0]).toMatch(/^swath\.geojson: /);
  });

  it("keeps the shown run time when a refresh has an older one (US-02.4)", async () => {
    await mount();

    answer = ranAt("2024-05-29T12:10:00Z");
    await pass(LIVE_REFRESH_MS);

    expect(last().data?.now.run_time).toBe("2024-05-29T12:14:00Z");
  });

  it("skips a layer that fails its guard with one note that names it (US-02.3)", async () => {
    answer = () => jsonResponse(document_((doc) => (doc.warnings = { type: "FeatureCollection", features: "no" })));
    await mount();

    expect(last().data?.warnings).toBeNull();
    expect(last().data?.swath?.features).toHaveLength(6);
    expect(last().data?.reports?.features).toHaveLength(10);
    expect(last().data?.notes).toEqual(["warnings.geojson: receipt is not an object"]);
  });

  it.each([
    ["a 502 answer", () => jsonResponse({ error: "live data is not available" }, 502), "api/live: HTTP 502"],
    ["an answer with no now part", () => jsonResponse(null), "now: now is not an object"],
  ])("gives the error state for %s (US-02.5)", async (_, reply, message) => {
    answer = reply;
    await mount();

    expect(last().status).toBe("error");
    expect(last().error?.message).toBe(message);
  });

  /** A reply after `ms`, unless the request is aborted first. */
  const slow = (ms: number) => (_call: number, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      setTimeout(() => resolve(jsonResponse(document_())), ms);
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });

  it("waits for an answer that takes 40 seconds, and stops after 60 (US-02.5)", async () => {
    expect(LIVE_TIMEOUT_MS).toBe(60_000);
    answer = slow(40_000);
    await mount();
    await pass(40_000);
    expect(last().status).toBe("ready");

    await act(() => render(null, host));
    states = [];
    answer = slow(90_000);
    await mount();
    await pass(LIVE_TIMEOUT_MS);
    await pass(1_000);
    expect(last().status).toBe("error");
  });

  describe("an old answer (US-02.2)", () => {
    const old = "2024-05-29T12:06:00Z"; // 10 minutes before the clock of the test

    it("asks once more after 20 seconds, then goes back to the 2-minute refresh", async () => {
      expect([LIVE_OLD_MS, LIVE_FOLLOW_UP_MS]).toEqual([600_000, 20_000]);
      answer = ranAt(old);
      await mount();

      await pass(LIVE_FOLLOW_UP_MS - 100);
      expect(urls).toHaveLength(1);
      await pass(200);
      expect(urls).toHaveLength(2);

      await pass(LIVE_REFRESH_MS - LIVE_FOLLOW_UP_MS - 1_000);
      expect(urls).toHaveLength(2);
      await pass(1_000);
      expect(urls).toHaveLength(3);
      await pass(LIVE_FOLLOW_UP_MS * 2);
      expect(urls).toHaveLength(3);
    });

    it("makes no early request for a run under 10 minutes old", async () => {
      answer = ranAt("2024-05-29T12:06:01Z");
      await mount();
      await pass(LIVE_FOLLOW_UP_MS * 2);

      expect(urls).toHaveLength(1);
    });

    it("asks once more after a return to the tab with an old answer", async () => {
      await mount();
      answer = ranAt(old);

      visibilityState = "hidden";
      await act(async () => emitVisibility());
      visibilityState = "visible";
      await act(async () => emitVisibility());
      await settle();
      expect(urls).toHaveLength(2);

      await pass(LIVE_FOLLOW_UP_MS);
      expect(urls).toHaveLength(3);
      await pass(LIVE_FOLLOW_UP_MS * 2);
      expect(urls).toHaveLength(3);
    });

    it("drops the early request while the tab is hidden", async () => {
      answer = ranAt(old);
      await mount();

      visibilityState = "hidden";
      await act(async () => emitVisibility());
      await pass(LIVE_FOLLOW_UP_MS * 2);

      expect(urls).toHaveLength(1);
    });

    it("drops the early request on unmount", async () => {
      answer = ranAt(old);
      await mount();

      await act(() => render(null, host));
      await pass(LIVE_FOLLOW_UP_MS * 2);

      expect(urls).toHaveLength(1);
    });
  });
});
