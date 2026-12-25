import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFetch } from "../data/fetch";
import { DataError, type Pairs, type Receipt, type ReportsFile, type Storm } from "../data/types";
import { RULER } from "../ruler";
import { resetRadiusKm, setRadiusKm } from "../state/radius";
import { ScorePane } from "./score-pane";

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
    style: {
      setProperty(k: string, v: unknown) {
        (el.style as Record<string, unknown>)[k] = v;
      },
    },
    onclick: null,
    onchange: null,
    oninput: null,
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
      el.childNodes.push(child);
      child.parentNode = el;
      el.firstChild = el.childNodes[0] ?? null;
      return child;
    },
    insertBefore(child: FakeDomNode, ref: FakeDomNode | null) {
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

function classOf(n: FakeDomNode): string {
  return String(n["class"] ?? n["className"] ?? "");
}

function hasClass(n: FakeDomNode, cls: string): boolean {
  return classOf(n).split(/\s+/).includes(cls);
}

const receipt: Receipt = {
  storm_date: "2024-05-28",
  sources: [{ source: "SPC", product: "WCM hail (wcm)", file: "240528.csv" }],
  confidence: "Radar-estimated hail size. Literature skill: HSS about 0.38 at 30 mm.",
  run_time: "2024-06-01T00:00:00Z",
  package_version: "0.1.0",
};

const storm: Storm = {
  storm_date: "2024-05-28",
  report_count: 1,
  max_size_in: 2.0,
  report_source: "wcm",
  max_mesh_mm: 50,
  scored_reports: 1,
  excluded_reports: 0,
  table: [],
  parcel_total: 100,
  files: {
    swath: "storms/2024-05-28/swath.geojson",
    reports: "storms/2024-05-28/reports.geojson",
    pairs: "storms/2024-05-28/pairs.json",
    zip_counts: null,
    warnings: null,
    power: null,
    internet: null,
  },
};

const pairs: Pairs = {
  receipt,
  radius_km_default: 5,
  radius_km_max: 20,
  edge_margin_m: 1000,
  classes: RULER.map((r) => ({
    threshold_mm: r.threshold_mm,
    threshold_in: r.threshold_in,
    label: r.object,
    swath_km2: 12,
    unverifiable_km2: Array.from({ length: 21 }, () => 3),
  })),
  reports: [
    {
      id: 1,
      size_in: 2.0,
      edge_m: 30000,
      dist_m: RULER.map(() => 1000),
    },
  ],
};

const reports: ReportsFile = {
  type: "FeatureCollection",
  receipt,
  features: [],
};

describe("ScorePane row PeekDrawer with ContingencyGrid (US-01.1, US-05.1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRadiusKm();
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
    });
    setFetch(async () =>
      new Response(JSON.stringify(pairs), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  });

  afterEach(() => {
    setFetch(null);
    resetRadiusKm();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("opens PeekDrawer with ContingencyGrid when clicking a ScorePane size class row and closes on Close", async () => {
    const host = makeFakeElement("div");
    await act(() =>
      render(
        h(ScorePane, {
          storm,
          reports: { status: "ready", data: reports, retry: () => {} },
        }),
        host as unknown as HTMLElement,
      ),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));

    expect(findDomNodes(host, (n) => hasClass(n, "peek-drawer"))).toHaveLength(0);
    expect(findDomNodes(host, (n) => hasClass(n, "cgrid"))).toHaveLength(0);
    const classBtn = findDomNodes(host, (n) => n.tagName === "BUTTON" && hasClass(n, "class-pick"))[1]!;
    expect(classBtn).toBeDefined();

    await act(() => {
      (classBtn["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });

    const drawers = findDomNodes(host, (n) => hasClass(n, "peek-drawer"));
    expect(drawers).toHaveLength(1);
    const drawer = drawers[0]!;
    expect(findDomNodes(drawer, (n) => hasClass(n, "cgrid"))).toHaveLength(1);
    const receiptList = findDomNodes(drawer, (n) => n.tagName === "DL" && hasClass(n, "receipt-list"))[0]!;
    expect(receiptList.childNodes.some((child) => child.tagName === "DIV")).toBe(false);
    expect(domText(drawer)).toContain("Scored reports");
    expect(domText(drawer)).toContain("Unverifiable km²");

    const closeBtn = findDomNodes(drawer, (n) => n.tagName === "BUTTON" && domText(n).trim() === "Close")[0]!;
    await act(() => {
      (closeBtn["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });
    expect(findDomNodes(host, (n) => hasClass(n, "peek-drawer"))).toHaveLength(0);
  });

  it("holds one open drawer: a report replaces the size class", async () => {
    const host = makeFakeElement("div");
    await act(() =>
      render(h(ScorePane, { storm, reports: { status: "ready", data: reports, retry: () => {} } }), host as unknown as HTMLElement),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    const click = (n: FakeDomNode) =>
      act(() => {
        (n["on_click"] as (e: { type: string }) => void)({ type: "click" });
      });
    const picks = () => findDomNodes(host, (n) => n.tagName === "BUTTON" && hasClass(n, "class-pick"));

    await click(picks()[1]!);
    await click(picks().at(-1)!);

    const drawers = findDomNodes(host, (n) => hasClass(n, "peek-drawer"));
    expect(drawers).toHaveLength(1);
    expect(domText(drawers[0]!)).toContain("Report #2");
  });

  it("closes the drawer when a new pairs file replaces the one that it shows", async () => {
    const host = makeFakeElement("div");
    const show = async (runTime: string) => {
      await act(() =>
        render(h(ScorePane, { storm, runTime, reports: { status: "ready", data: reports, retry: () => {} } }), host as unknown as HTMLElement),
      );
      await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    };
    await show("2024-06-01T00:00:00Z");
    const pick = findDomNodes(host, (n) => n.tagName === "BUTTON" && hasClass(n, "class-pick"))[1]!;
    await act(() => {
      (pick["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });
    expect(findDomNodes(host, (n) => hasClass(n, "peek-drawer"))).toHaveLength(1);

    await show("2024-06-02T00:00:00Z");
    expect(findDomNodes(host, (n) => hasClass(n, "class-pick")).length).toBeGreaterThan(0);
    expect(findDomNodes(host, (n) => hasClass(n, "peek-drawer"))).toHaveLength(0);
  });

  it("names one scored report in the singular", async () => {
    const host = makeFakeElement("div");
    await act(() =>
      render(h(ScorePane, { storm, reports: { status: "ready", data: reports, retry: () => {} } }), host as unknown as HTMLElement),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));

    expect(domText(host)).toContain("1 scored report \u00b7");
  });

  it("renders the score-pane tables with the table-fit class (G4)", async () => {
    const host = makeFakeElement("div");
    await act(() =>
      render(
        h(ScorePane, {
          storm,
          reports: { status: "ready", data: reports, retry: () => {} },
        }),
        host as unknown as HTMLElement,
      ),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));

    const tables = findDomNodes(host, (n) => n.tagName === "TABLE");
    expect(tables.length).toBeGreaterThanOrEqual(2);
    for (const t of tables) expect(hasClass(t, "table-fit")).toBe(true);
  });

  it("clamps shared radius above radius_km_max without throwing in ScorePane", async () => {
    const tightPairs: Pairs = {
      ...pairs,
      radius_km_max: 10,
      classes: pairs.classes.map((c) => ({ ...c, unverifiable_km2: Array.from({ length: 11 }, () => 3) })),
    };
    setFetch(async () =>
      new Response(JSON.stringify(tightPairs), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    setRadiusKm(18);

    const host = makeFakeElement("div");
    await act(() =>
      render(
        h(ScorePane, {
          storm,
          reports: { status: "ready", data: reports, retry: () => {} },
        }),
        host as unknown as HTMLElement,
      ),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));

    expect(findDomNodes(host, (n) => hasClass(n, "state-error"))).toHaveLength(0);
    const slider = findDomNodes(host, (n) => n.tagName === "INPUT" && n["type"] === "range")[0]!;
    expect(slider["max"]).toBe(10);
    expect(slider["value"]).toBe(10);
  });

  it("shows the error of a failed reports file with a Retry (U-07)", async () => {
    const retry = vi.fn();
    const error = new DataError("reports.geojson", "HTTP 500");
    const host = makeFakeElement("div");
    await act(() =>
      render(h(ScorePane, { storm, reports: { status: "error", error, retry } }), host as unknown as HTMLElement),
    );
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));

    const state = findDomNodes(host, (n) => hasClass(n, "state-error"))[0]!;
    expect(domText(state)).toContain("reports.geojson");
    const button = findDomNodes(state, (n) => n.tagName === "BUTTON")[0]!;
    await act(() => {
      (button["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });
    expect(retry).toHaveBeenCalledTimes(1);
    // the per-class table and the outcomes stay: they come from pairs.json
    expect(findDomNodes(host, (n) => n.tagName === "TABLE").length).toBeGreaterThanOrEqual(2);
  });
});

