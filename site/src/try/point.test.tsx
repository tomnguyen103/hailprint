import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../state/theme", () => ({
  useTheme: () => ({ pref: "system", resolved: "light", set: () => {} }),
}));

const flyToCalls: Array<[[number, number], number]> = [];
const fitCalls: unknown[] = [];

vi.mock("../storms/map/create-map", () => ({
  createMap: async () => ({
    basemap: false,
    map: { on() {}, queryRenderedFeatures: () => [] },
    setData() {},
    setCounties() {},
    setFill() {},
    setPoint() {},
    flyTo(center: [number, number], zoom: number) {
      flyToCalls.push([center, zoom]);
    },
    fit(box: unknown) {
      fitCalls.push(box);
    },
    setTheme() {},
    setClassVisible() {},
    setLayerVisible() {},
    setWarnings() {},
    setReportCutoff() {},
    destroy() {},
  }),
}));

import { resetCounties } from "../county";
import { METRO_FIPS, STEP_MINUTES, STEPS } from "../data/constants";
import { setFetch } from "../data/fetch";
import type {
  InternetFile,
  PowerFile,
  Receipt,
  ReportsFile,
  Storm,
  StormsIndex,
  SwathFile,
  WarningsFile,
} from "../data/types";
import { clearFileCache } from "../state/pairs-all";
import { clearPin, getPinState, resetPinStore, setPinRadiusKm, setPresetPin } from "../state/pin";
import { MapPane } from "../storms/map-pane";
import { LiveMap } from "../storms/map/live-map";
import { Inspector, InspectorView } from "../storms/map/inspector";
import { PointCheck } from "./point";
import * as pointAnalysis from "./point-analysis";

interface FakeDomNode {
  nodeType: number;
  tagName: string;
  data?: string;
  childNodes: FakeDomNode[];
  firstChild: FakeDomNode | null;
  parentNode: FakeDomNode | null;
  namespaceURI: string;
  style: Record<string, unknown>;
  [key: string]: unknown;
}

function makeFakeElement(tag: string, text = ""): FakeDomNode {
  const el: FakeDomNode = {
    nodeType: tag === "#text" ? 3 : 1,
    tagName: tag.toUpperCase(),
    data: text,
    childNodes: [],
    firstChild: null,
    parentNode: null,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    style: {},
    onclick: null,
    onchange: null,
    oninput: null,
    onsubmit: null,
    setAttribute(k: string, v: unknown) {
      el[k] = v;
    },
    removeAttribute(k: string) {
      delete el[k];
    },
    addEventListener(type: string, fn: (e?: unknown) => void) {
      el[`on_${type}`] = fn.bind(el);
    },
    removeEventListener(type: string) {
      delete el[`on_${type}`];
    },
    appendChild(child: FakeDomNode) {
      if (child.parentNode) {
        const prev = child.parentNode.childNodes;
        const i = prev.indexOf(child);
        if (i >= 0) prev.splice(i, 1);
      }
      el.childNodes.push(child);
      child.parentNode = el;
      el.firstChild = el.childNodes[0] ?? null;
      return child;
    },
    insertBefore(child: FakeDomNode, ref: FakeDomNode | null) {
      if (child.parentNode) {
        const prev = child.parentNode.childNodes;
        const i = prev.indexOf(child);
        if (i >= 0) prev.splice(i, 1);
      }
      const idx = ref ? el.childNodes.indexOf(ref) : -1;
      if (idx >= 0) el.childNodes.splice(idx, 0, child);
      else el.childNodes.push(child);
      child.parentNode = el;
      el.firstChild = el.childNodes[0] ?? null;
      return child;
    },
    removeChild(child: FakeDomNode) {
      const idx = el.childNodes.indexOf(child);
      if (idx >= 0) el.childNodes.splice(idx, 1);
      child.parentNode = null;
      el.firstChild = el.childNodes[0] ?? null;
      return child;
    },
    focus() {},
  };
  return el;
}

function domText(node: FakeDomNode): string {
  if (node.nodeType === 3) return String(node.data ?? "");
  return node.childNodes.map(domText).join("");
}

function findDomNodes(root: FakeDomNode, match: (n: FakeDomNode) => boolean, out: FakeDomNode[] = []): FakeDomNode[] {
  if (match(root)) out.push(root);
  for (const child of root.childNodes) findDomNodes(child, match, out);
  return out;
}

const receipt: Receipt = {
  storm_date: "2024-05-28",
  sources: [{ source: "NOAA MRMS", product: "MESH_Max_1440min", file: "2024-05-28.grib2" }],
  confidence: "Radar-estimated hail size. Literature skill: HSS about 0.38 at 30 mm.",
  run_time: "2024-05-29T12:00:00Z",
  package_version: "0.1.0",
};

const square = (x0: number, y0: number, x1: number, y1: number) => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
  [x0, y0],
];

const swathFixture: SwathFile = {
  type: "FeatureCollection",
  receipt,
  features: [
    {
      type: "Feature",
      properties: { threshold_mm: 25.4, threshold_in: 1.0, label: "quarter", area_km2: 45 },
      geometry: { type: "MultiPolygon", coordinates: [[square(-95.6, 29.7, -95.45, 29.85)]] },
    },
  ],
};

const reportsFixture: ReportsFile = {
  type: "FeatureCollection",
  receipt,
  features: [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [-95.5297, 29.7752] },
      properties: { id: 1, time: "2335", location: "Memorial", county: "Harris", state: "TX", size_in: 1.5 },
    },
  ],
};

const warningsFixture: WarningsFile = {
  type: "FeatureCollection",
  receipt,
  features: [
    {
      type: "Feature",
      properties: {
        phenomena: "SV",
        significance: "W",
        event_label: "Severe Thunderstorm Warning",
        eventid: 19,
        polygon_begin: "2024-05-28T23:30:00Z",
        polygon_end: "2024-05-29T00:15:00Z",
        product_id: "HGX-SV-19",
      },
      geometry: { type: "MultiPolygon", coordinates: [[square(-95.6, 29.7, -95.3, 29.85)]] },
    },
  ],
};

const powerFixture: PowerFile = {
  receipt,
  window: { start: "2024-05-28T12:00:00Z", step_minutes: STEP_MINUTES, steps: STEPS },
  source: "eaglei",
  utilities: null,
  counties: METRO_FIPS.map((fips, idx) => {
    const out = Array<number | null>(STEPS).fill(0);
    if (fips === "48201") out[60] = 251830;
    return {
      fips,
      name: fips === "48201" ? "Harris" : `County ${idx}`,
      customers: 2_200_000,
      out,
    };
  }),
};

const internetFixture: InternetFile = {
  receipt,
  window: { start: "2024-05-28T12:00:00Z", step_minutes: STEP_MINUTES, steps: STEPS },
  signal: "ping-slash24",
  baseline_days: 7,
  counties: METRO_FIPS.map((fips, idx) => {
    const ratio = Array<number | null>(STEPS).fill(1.0);
    if (fips === "48201") ratio[46] = 0.961;
    return {
      fips,
      name: fips === "48201" ? "Harris" : `County ${idx}`,
      baseline: 2400,
      ratio,
    };
  }),
};

const countiesFixture = {
  type: "FeatureCollection",
  features: METRO_FIPS.map((fips) => ({
    type: "Feature",
    properties: { fips, name: fips === "48201" ? "Harris" : `County ${fips}` },
    geometry: {
      type: "MultiPolygon",
      coordinates: [[square(fips === "48201" ? -96.0 : -95.0, 29.4, -95.0, 30.2)]],
    },
  })),
};

const stormRow: Storm = {
  storm_date: "2024-05-28",
  report_count: 1,
  max_size_in: 1.5,
  report_source: "wcm",
  max_mesh_mm: 25.4,
  scored_reports: 1,
  excluded_reports: 0,
  table: [],
  parcel_total: 100,
  files: {
    swath: "storms/2024-05-28/swath.geojson",
    reports: "storms/2024-05-28/reports.geojson",
    pairs: "storms/2024-05-28/pairs.json",
    zip_counts: null,
    power: "storms/2024-05-28/power.json",
    internet: "storms/2024-05-28/internet.json",
    warnings: "storms/2024-05-28/warnings.geojson",
  },
};

const indexFixture: StormsIndex = {
  confidence: receipt.confidence,
  run_time: receipt.run_time,
  package_version: receipt.package_version,
  radius_km_default: 5,
  storms: [stormRow],
};

describe("Inspector upgrade (US-04.3)", () => {
  beforeEach(() => {
    resetPinStore();
    vi.stubGlobal("document", {
      createElement: (tag: string) => makeFakeElement(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => makeFakeElement("#text", text),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders nearest swath distance when coveringMm is null, warnings with Jump button, power peak and internet trough Jump buttons, Pin toggle, and /try/point link", async () => {
    const jumpedSteps: number[] = [];
    const host = makeFakeElement("div");
    await act(() =>
      render(
        h(Inspector, {
          pick: {
            lngLat: [-95.3698, 29.7604],
            coveringMm: null,
            nearest: {
              feature: reportsFixture.features[0]!,
              km: 15.5,
            },
          },
          receipt,
          swath: swathFixture,
          warnings: warningsFixture,
          power: powerFixture,
          internet: internetFixture,
          step: 46,
          onStep: (s) => jumpedSteps.push(s),
          fips: "48201",
          onCounty: () => {},
          onClose: () => {},
        }),
        host as unknown as HTMLElement,
      ),
    );

    const text = domText(host);
    expect(text).toContain("Nearest swath");
    expect(text).toContain("7.8 km");
    expect(text).toContain("Warnings at point");
    expect(text).toContain("Severe Thunderstorm Warning");
    expect(text).toContain("Pin point");
    expect(text).toContain("Open in Point check");

    const buttons = findDomNodes(host, (n) => n.tagName === "BUTTON");
    const jumpWarn = buttons.find(
      (b) => domText(b).includes("Jump") && !domText(b).includes("peak") && !domText(b).includes("trough"),
    );
    const jumpPeak = buttons.find((b) => domText(b).includes("Jump to peak"));
    const jumpTrough = buttons.find((b) => domText(b).includes("Jump to trough"));
    expect(jumpWarn).toBeDefined();
    expect(jumpPeak).toBeDefined();
    expect(jumpTrough).toBeDefined();

    await act(() => {
      (jumpWarn!["on_click"] as (e: { type: string }) => void)({ type: "click" });
      (jumpPeak!["on_click"] as (e: { type: string }) => void)({ type: "click" });
      (jumpTrough!["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });
    expect(jumpedSteps).toEqual([46, 60, 46]);

    const pinBtn = buttons.find((b) => domText(b).includes("Pin point"))!;
    await act(() => {
      (pinBtn["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });
    expect(getPinState().pin?.lngLat).toEqual([-95.3698, 29.7604]);
    expect(typeof InspectorView).toBe("function");
  });
});

describe("PointCheck workbench (US-04.1, US-04.2, US-04.4)", () => {
  const storageWrites: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    storageWrites.length = 0;
    flyToCalls.length = 0;
    fitCalls.length = 0;
    resetPinStore();
    clearFileCache();
    resetCounties();
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: (k: string) => storageWrites.push(k),
    });
    vi.stubGlobal("document", {
      createElement: (tag: string) => makeFakeElement(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => makeFakeElement("#text", text),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("window", {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: number) => clearTimeout(id),
      matchMedia: () => ({ matches: false }),
    });
    setFetch(async (input) => {
      const url = String(input).split("?")[0]!;
      if (url.endsWith("/counties.geojson")) {
        return new Response(JSON.stringify(countiesFixture), { status: 200 });
      }
      if (url.endsWith("swath.geojson")) {
        return new Response(JSON.stringify(swathFixture), { status: 200 });
      }
      if (url.endsWith("reports.geojson")) {
        return new Response(JSON.stringify(reportsFixture), { status: 200 });
      }
      if (url.endsWith("warnings.geojson")) {
        return new Response(JSON.stringify(warningsFixture), { status: 200 });
      }
      if (url.endsWith("power.json")) {
        return new Response(JSON.stringify(powerFixture), { status: 200 });
      }
      if (url.endsWith("internet.json")) {
        return new Response(JSON.stringify(internetFixture), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
  });

  afterEach(() => {
    setFetch(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("updates shared pin on preset selection, renders stamp strip, 4 rollup facts, and 7-column proximity table, and writes 0 coordinates to localStorage", async () => {
    setPresetPin("memorial");
    expect(getPinState().pin?.label).toBe("Memorial (77024)");

    const host = makeFakeElement("div");
    await act(() => render(h(PointCheck, { index: indexFixture }), host as unknown as HTMLElement));
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    await act(() => render(h(PointCheck, { index: indexFixture }), host as unknown as HTMLElement));

    const text = domText(host);
    expect(text).toContain("Pin location");
    expect(text).toContain("Clear pin");
    expect(text).toContain("Memorial (77024)");
    expect(text).toContain("Harris County (48201)");
    expect(text).toContain("Inside Harris MESH crop");
    expect(text).not.toContain("Check live NWS & outage feeds");
    expect(text).toContain("2024-05-28");
    expect(text).toContain("quarter");

    const buttons = findDomNodes(host, (n) => n.tagName === "BUTTON");
    for (const btn of buttons) {
      const words = domText(btn).trim().split(/\s+/).filter(Boolean);
      expect(words.length).toBeLessThanOrEqual(3);
    }

    const headers = findDomNodes(host, (n) => n.tagName === "TH" && n["scope"] === "col");
    expect(headers).toHaveLength(7);
    expect(storageWrites).toEqual([]);
  });

  it("isolates a single failed impact file (e.g. 2024-05-28/power.json HTTP 500) to its cell with an inline Retry button while rendering hail, reports, warnings, and other storms normally (CR-03.1, CR-03.2)", async () => {
    let failPower = true;
    const storm2: Storm = {
      ...stormRow,
      storm_date: "2024-05-16",
      files: {
        swath: "storms/2024-05-16/swath.geojson",
        reports: "storms/2024-05-16/reports.geojson",
        pairs: "storms/2024-05-16/pairs.json",
        zip_counts: null,
        power: "storms/2024-05-16/power.json",
        internet: "storms/2024-05-16/internet.json",
        warnings: "storms/2024-05-16/warnings.geojson",
      },
    };
    const twoStormIndex: StormsIndex = {
      ...indexFixture,
      storms: [stormRow, storm2],
    };

    setFetch(async (input) => {
      const url = String(input).split("?")[0]!;
      if (url.endsWith("/counties.geojson")) {
        return new Response(JSON.stringify(countiesFixture), { status: 200 });
      }
      if (url.endsWith("swath.geojson")) {
        return new Response(JSON.stringify(swathFixture), { status: 200 });
      }
      if (url.endsWith("reports.geojson")) {
        return new Response(JSON.stringify(reportsFixture), { status: 200 });
      }
      if (url.endsWith("warnings.geojson")) {
        return new Response(JSON.stringify(warningsFixture), { status: 200 });
      }
      if (url.endsWith("2024-05-28/power.json") && failPower) {
        return new Response("upstream failure", { status: 500 });
      }
      if (url.endsWith("power.json")) {
        return new Response(JSON.stringify(powerFixture), { status: 200 });
      }
      if (url.endsWith("internet.json")) {
        return new Response(JSON.stringify(internetFixture), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    setPresetPin("memorial");
    const host = makeFakeElement("div");
    await act(() => render(h(PointCheck, { index: twoStormIndex }), host as unknown as HTMLElement));
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    await act(() => render(h(PointCheck, { index: twoStormIndex }), host as unknown as HTMLElement));

    const text = domText(host);
    // Hail swath, SPC reports, warnings, and the other storm row still render normally!
    expect(text).toContain("Radar-estimated hail size (at pin / \u2264 5 km)");
    expect(text).toContain("SPC reports \u2264 5 km");
    expect(text).toContain("quarter");
    expect(text).toContain("2024-05-16");
    // Only the failed cell renders the isolated error + Retry button
    expect(text).toContain("Power off (power.json: HTTP 500)");
    expect(text).toContain("Retry");

    // Clicking Retry refetches the evicted 2024-05-28/power.json and resolves the cell
    failPower = false;
    const retryBtn = findDomNodes(
      host,
      (n) => n.tagName === "BUTTON" && domText(n).trim() === "Retry",
    )[0]!;
    await act(() => {
      (retryBtn["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    await act(() => render(h(PointCheck, { index: twoStormIndex }), host as unknown as HTMLElement));
    expect(domText(host)).not.toContain("Power off (power.json: HTTP 500)");
    expect(domText(host)).toContain("251,830");
  });

  it("auto-opens Inspector on MapPane mount with active pin, calls flyTo(pin.lngLat, 11), syncs county, and persists across storm date switches without manual Inspect pin button (CR-05.1)", async () => {
    setPresetPin("memorial");
    const pickedCounties: string[] = [];
    const host = makeFakeElement("div");

    await act(() =>
      render(
        h(MapPane, {
          storm: stormRow,
          reports: { status: "ready", data: reportsFixture, retry: () => {} },
          power: { status: "ready", data: powerFixture },
          internet: { status: "ready", data: internetFixture },
          step: 46,
          onStep: () => {},
          fips: "48201",
          onCounty: (f) => pickedCounties.push(f),
        }),
        host as unknown as HTMLElement,
      ),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    await act(() =>
      render(
        h(MapPane, {
          storm: stormRow,
          reports: { status: "ready", data: reportsFixture, retry: () => {} },
          power: { status: "ready", data: powerFixture },
          internet: { status: "ready", data: internetFixture },
          step: 46,
          onStep: () => {},
          fips: "48201",
          onCounty: (f) => pickedCounties.push(f),
        }),
        host as unknown as HTMLElement,
      ),
    );

    const text1 = domText(host);
    expect(text1).toContain("Open in Point check");
    expect(text1).toContain("within 5 km");
    expect(text1).not.toContain("Inspect pin");
    expect(flyToCalls.some(([center, zoom]) => center[0] === -95.518 && center[1] === 29.785 && zoom === 11)).toBe(
      true,
    );
    expect(pickedCounties).toContain("48201");

    // Switching storm date keeps Inspector open at the pinned coordinate
    const storm2: Storm = {
      ...stormRow,
      storm_date: "2024-05-16",
      files: {
        ...stormRow.files,
        swath: "storms/2024-05-16/swath.geojson",
        warnings: "storms/2024-05-16/warnings.geojson",
      },
    };
    await act(() =>
      render(
        h(MapPane, {
          storm: storm2,
          reports: { status: "ready", data: reportsFixture, retry: () => {} },
          power: { status: "ready", data: powerFixture },
          internet: { status: "ready", data: internetFixture },
          step: 46,
          onStep: () => {},
          fips: "48201",
          onCounty: (f) => pickedCounties.push(f),
        }),
        host as unknown as HTMLElement,
      ),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    await act(() =>
      render(
        h(MapPane, {
          storm: storm2,
          reports: { status: "ready", data: reportsFixture, retry: () => {} },
          power: { status: "ready", data: powerFixture },
          internet: { status: "ready", data: internetFixture },
          step: 46,
          onStep: () => {},
          fips: "48201",
          onCounty: (f) => pickedCounties.push(f),
        }),
        host as unknown as HTMLElement,
      ),
    );

    expect(domText(host)).toContain("Open in Point check");
  });

  it("keeps the MapPane camera when a new publish reloads the same storm date", async () => {
    setFetch(async (input) => {
      const url = String(input).split("?")[0]!;
      const body = url.endsWith("/counties.geojson") ? countiesFixture : url.endsWith("warnings.geojson") ? warningsFixture : swathFixture;
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const host = makeFakeElement("div");
    const show = async (runTime: string, date = stormRow.storm_date) => {
      for (let i = 0; i < 2; i++) {
        await act(() =>
          render(
            h(MapPane, {
              storm: { ...stormRow, storm_date: date },
              runTime,
              reports: { status: "ready", data: reportsFixture, retry: () => {} },
              power: { status: "ready", data: powerFixture },
              internet: { status: "ready", data: internetFixture },
              step: 46,
              onStep: () => {},
              fips: "48201",
              onCounty: () => {},
            }),
            host as unknown as HTMLElement,
          ),
        );
        await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
      }
    };
    await show("2026-12-21T14:00:00Z");
    expect(fitCalls.length).toBeGreaterThan(0);
    fitCalls.length = 0; // a pane that an earlier test left mounted can fit once too
    await show("2026-12-22T14:00:00Z");
    expect(fitCalls).toHaveLength(0);
    await show("2026-12-22T14:00:00Z", "2024-05-16");
    expect(fitCalls).toHaveLength(1);
  });

  it("keeps the MapPane camera and the pick when the pin clears (US-04.1)", async () => {
    setPresetPin("memorial");
    const host = makeFakeElement("div");
    const show = async () => {
      for (let i = 0; i < 2; i++) {
        await act(() =>
          render(
            h(MapPane, {
              storm: stormRow,
              reports: { status: "ready", data: reportsFixture, retry: () => {} },
              power: { status: "ready", data: powerFixture },
              internet: { status: "ready", data: internetFixture },
              step: 46,
              onStep: () => {},
              fips: "48201",
              onCounty: () => {},
            }),
            host as unknown as HTMLElement,
          ),
        );
        await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
      }
    };
    await show();
    expect(domText(host)).toContain("Open in Point check");
    fitCalls.length = 0;
    await act(() => {
      clearPin();
    });
    await show();
    expect(fitCalls).toHaveLength(0);
    expect(domText(host)).toContain("Open in Point check");
  });

  it("offers a minus on the longitude keypad and keeps decimal for latitude (US-04.3)", async () => {
    const host = makeFakeElement("div");
    await act(() => render(h(PointCheck, { index: indexFixture }), host as unknown as HTMLElement));
    const input = (name: string) => findDomNodes(host, (n) => n.tagName === "INPUT" && n["name"] === name)[0]!;
    expect(input("latitude")["inputMode"]).toBe("decimal");
    expect(input("longitude")["inputMode"]).toBeUndefined();
  });

  it("fits the live map when a swath appears and not on each refresh", async () => {
    const host = makeFakeElement("div");
    const show = async (swath: SwathFile) => {
      await act(() => render(h(LiveMap, { swath, reports: null, warnings: null }), host as unknown as HTMLElement));
      await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    };
    const at = (run_time: string, features = swathFixture.features): SwathFile => ({
      ...swathFixture,
      features,
      receipt: { ...swathFixture.receipt, run_time },
    });
    await show(at("2026-12-22T10:00:00Z", []));
    expect(fitCalls).toHaveLength(1);
    await show(at("2026-12-22T10:10:00Z"));
    expect(fitCalls).toHaveLength(2);
    await show(at("2026-12-22T10:20:00Z"));
    expect(fitCalls).toHaveLength(2);
  });

  it("does not recompute computeStormPointDistances when only radiusKm changes in PointCheck (US-12.2)", async () => {
    const spy = vi.spyOn(pointAnalysis, "computeStormPointDistances");
    setPresetPin("memorial");
    const host = makeFakeElement("div");
    await act(() => render(h(PointCheck, { index: indexFixture }), host as unknown as HTMLElement));
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    await act(() => render(h(PointCheck, { index: indexFixture }), host as unknown as HTMLElement));

    const callsBeforeRadiusChange = spy.mock.calls.length;
    expect(callsBeforeRadiusChange).toBeGreaterThan(0);

    await act(() => {
      setPinRadiusKm(12);
    });
    await act(() => render(h(PointCheck, { index: indexFixture }), host as unknown as HTMLElement));
    expect(spy.mock.calls.length).toBe(callsBeforeRadiusChange);
    spy.mockRestore();
  });

  it("shows Cypress (77433) as a local example on a first visit and never writes it to the shared pin (AUD-23)", async () => {
    expect(getPinState().pin).toBeNull();
    const host = makeFakeElement("div");
    await act(() => render(h(PointCheck, { index: indexFixture }), host as unknown as HTMLElement));
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    await act(() => render(h(PointCheck, { index: indexFixture }), host as unknown as HTMLElement));

    expect(getPinState().pin).toBeNull();
    expect(domText(host)).toContain("Cypress (77433), example");

    const clear = findDomNodes(host, (n) => n.tagName === "BUTTON" && domText(n) === "Clear pin")[0]!;
    await act(() => (clear["on_click"] as (e: { type: string }) => void)({ type: "click" }));
    expect(domText(host)).not.toContain("Cypress (77433), example");
  });

  it("keeps the other storm dates when one swath file fails", async () => {
    setPresetPin("memorial");
    const second = "storms/2024-05-16/swath.geojson";
    const index: StormsIndex = {
      ...indexFixture,
      storms: [stormRow, { ...stormRow, storm_date: "2024-05-16", files: { ...stormRow.files, swath: second } }],
    };
    setFetch(async (input) => {
      const url = String(input).split("?")[0]!;
      if (url.endsWith(second)) return new Response("no", { status: 404 });
      const body = url.endsWith("/counties.geojson")
        ? countiesFixture
        : url.endsWith("reports.geojson")
          ? reportsFixture
          : url.endsWith("warnings.geojson")
            ? warningsFixture
            : url.endsWith("power.json")
              ? powerFixture
              : url.endsWith("internet.json")
                ? internetFixture
                : swathFixture;
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const host = makeFakeElement("div");
    for (let i = 0; i < 2; i++) {
      await act(() => render(h(PointCheck, { index }), host as unknown as HTMLElement));
      await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    }
    const rows = findDomNodes(host, (n) => n.tagName === "TR").slice(1).map(domText);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("(at pin)");
    expect(rows[1]).toContain("Swath off (");
    // U-10: a row header per date, and names that tell the rows apart.
    const headers = findDomNodes(host, (n) => n.tagName === "TH" && n["scope"] === "row");
    expect(headers).toHaveLength(2);
    const buttons = findDomNodes(host, (n) => n.tagName === "BUTTON").map((n) => n["aria-label"]);
    expect(buttons).toContain("Preview 2024-05-16 on the map");
    expect(buttons).toContain("Retry swath.geojson for 2024-05-16");
    expect(domText(host)).toContain("(no data for 1 date)");

    const preview = findDomNodes(host, (n) => n.tagName === "BUTTON" && domText(n) === "Preview").at(-1)!;
    await act(async () => void (preview["on_click"] as (e: { type: string }) => void)({ type: "click" }));
    expect(domText(host)).toContain("Map preview: 2024-05-16");
  });

  it("keeps the hail, report, and warning results when the county outline fails", async () => {
    resetCounties();
    setPresetPin("memorial");
    const quiet = "storms/2024-05-16/reports.geojson";
    const index: StormsIndex = {
      ...indexFixture,
      storms: [stormRow, { ...stormRow, storm_date: "2024-05-16", files: { ...stormRow.files, reports: quiet } }],
    };
    setFetch(async (input) => {
      const url = String(input).split("?")[0]!;
      if (url.endsWith("/counties.geojson")) return new Response("no", { status: 500 });
      const body = url.endsWith(quiet)
        ? { ...reportsFixture, features: [] }
        : url.endsWith("reports.geojson")
          ? reportsFixture
          : url.endsWith("warnings.geojson")
            ? warningsFixture
            : url.endsWith("power.json")
              ? powerFixture
              : url.endsWith("internet.json")
                ? internetFixture
                : swathFixture;
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const host = makeFakeElement("div");
    for (let i = 0; i < 2; i++) {
      await act(() => render(h(PointCheck, { index }), host as unknown as HTMLElement));
      await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    }
    const text = domText(host);
    expect(text).toContain("counties.geojson");
    expect(text).toContain("Worst county peak: no data");
    const rows = findDomNodes(host, (n) => n.tagName === "TR")
      .slice(1)
      .map((row) => findDomNodes(row, (n) => n.tagName === "TD" || n.tagName === "TH").map(domText));
    expect(rows).toHaveLength(2);
    expect(rows[0]![1]).toContain("(at pin)");
    expect(rows[0]![2]).toContain("max 1.5");
    expect(rows[1]![2]).toBe("no data");
    expect(rows[0]![4]).toBe("no data");
  });

  it("exports only visibleRows to CSV when filtered to Near pin", async () => {
    const quietSwath: SwathFile = {
      type: "FeatureCollection",
      receipt: { ...receipt, storm_date: "2024-05-16" },
      features: [],
    };
    const quietReports: ReportsFile = {
      type: "FeatureCollection",
      receipt: { ...receipt, storm_date: "2024-05-16" },
      features: [],
    };
    const quietWarnings: WarningsFile = {
      type: "FeatureCollection",
      receipt: { ...receipt, storm_date: "2024-05-16" },
      features: [],
    };
    const quietStorm: Storm = {
      ...stormRow,
      storm_date: "2024-05-16",
      files: {
        swath: "storms/2024-05-16/swath.geojson",
        reports: "storms/2024-05-16/reports.geojson",
        pairs: "storms/2024-05-16/pairs.json",
        zip_counts: null,
        power: null,
        internet: null,
        warnings: "storms/2024-05-16/warnings.geojson",
      },
    };
    const twoStormIndex: StormsIndex = {
      ...indexFixture,
      storms: [stormRow, quietStorm],
    };

    setFetch(async (input) => {
      const url = String(input).split("?")[0]!;
      if (url.endsWith("/counties.geojson")) return new Response(JSON.stringify(countiesFixture), { status: 200 });
      if (url.endsWith("2024-05-16/swath.geojson")) return new Response(JSON.stringify(quietSwath), { status: 200 });
      if (url.endsWith("2024-05-16/reports.geojson")) return new Response(JSON.stringify(quietReports), { status: 200 });
      if (url.endsWith("2024-05-16/warnings.geojson")) return new Response(JSON.stringify(quietWarnings), { status: 200 });
      if (url.endsWith("swath.geojson")) return new Response(JSON.stringify(swathFixture), { status: 200 });
      if (url.endsWith("reports.geojson")) return new Response(JSON.stringify(reportsFixture), { status: 200 });
      if (url.endsWith("warnings.geojson")) return new Response(JSON.stringify(warningsFixture), { status: 200 });
      if (url.endsWith("power.json")) return new Response(JSON.stringify(powerFixture), { status: 200 });
      if (url.endsWith("internet.json")) return new Response(JSON.stringify(internetFixture), { status: 200 });
      return new Response("not found", { status: 404 });
    });

    const blobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (blob: Blob) => {
      blobs.push(blob);
      return "blob:test";
    };
    URL.revokeObjectURL = () => {};
    vi.stubGlobal("document", {
      createElement: (tag: string) => {
        const el = makeFakeElement(tag);
        el["click"] = () => {};
        return el;
      },
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => makeFakeElement("#text", text),
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    try {
      setPresetPin("memorial");
      const host = makeFakeElement("div");
      await act(() => render(h(PointCheck, { index: twoStormIndex }), host as unknown as HTMLElement));
      await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
      await act(() => render(h(PointCheck, { index: twoStormIndex }), host as unknown as HTMLElement));

      const nearPinBtn = findDomNodes(host, (n) => n.tagName === "BUTTON" && domText(n).includes("Near pin"))[0]!;
      await act(() => {
        (nearPinBtn["on_click"] as (e: { type: string }) => void)({ type: "click" });
      });

      const downloadBtn = findDomNodes(
        host,
        (n) => n.tagName === "BUTTON" && domText(n).trim().startsWith("Download CSV"),
      )[0]!;
      await act(() => {
        (downloadBtn["on_click"] as (e: { type: string }) => void)({ type: "click" });
      });

      expect(blobs).toHaveLength(1);
      expect(domText(downloadBtn)).toContain("(1)");
      const csvText = await blobs[0]!.text();
      expect(csvText).toContain("2024-05-28");
      expect(csvText).not.toContain("2024-05-16");
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});


describe("PointCheck worst county peak (S-03)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetPinStore();
    clearFileCache();
    resetCounties();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    vi.stubGlobal("document", {
      createElement: (tag: string) => makeFakeElement(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => makeFakeElement("#text", text),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("window", {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (id: number) => clearTimeout(id),
      matchMedia: () => ({ matches: false }),
    });
  });
  afterEach(() => {
    setFetch(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function textWith(power: PowerFile, storms: Storm[]): Promise<string> {
    setFetch(async (input) => {
      const url = String(input).split("?")[0]!;
      const body = url.endsWith("/counties.geojson")
        ? countiesFixture
        : url.endsWith("reports.geojson")
          ? reportsFixture
          : url.endsWith("warnings.geojson")
            ? warningsFixture
            : url.endsWith("power.json")
              ? power
              : url.endsWith("internet.json")
                ? internetFixture
                : swathFixture;
      return new Response(JSON.stringify(body), { status: 200 });
    });
    setPresetPin("memorial");
    const host = makeFakeElement("div");
    for (let i = 0; i < 2; i++) {
      await act(() => render(h(PointCheck, { index: { ...indexFixture, storms } }), host as unknown as HTMLElement));
      await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
    }
    return domText(host);
  }

  const noPower: Storm = { ...stormRow, storm_date: "2024-05-16", files: { ...stormRow.files, power: null } };
  const flat = (value: number | null): PowerFile => ({
    ...powerFixture,
    counties: powerFixture.counties.map((c) => ({ ...c, out: Array<number | null>(STEPS).fill(value) })),
  });

  it("reads no data, with the date count, when no power file gave a value", async () => {
    expect(await textWith(flat(null), [stormRow, noPower])).toContain("Worst county peak: no data for 2 dates");
  });

  it("reads none only when a value exists and none is above zero", async () => {
    expect(await textWith(flat(0), [stormRow, noPower])).toContain("Worst county peak: none (no data for 1 date)");
  });
});
