import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { h, render, type ComponentChildren, type Context, type VNode } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./app";
import { setFetch } from "./data/fetch";
import { match } from "./router";
import { AreaBoundary } from "./shell/area-boundary";

/** A request that settles only when its caller leaves, as the real fetch does, so a test frees its slots. */
const hangUntilAbort = (_url: string, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

type Current = { path: string; route: object };

// Every module that loads DOM, CSS, or MapLibre is a stub. The router and the boundary stay real.
const stub = vi.hoisted(() => ({
  layouts: [] as { children: unknown }[],
  log: [] as string[],
  replaced: [] as string[],
  shown: [] as { error: { message: string }; inLayout: boolean }[],
  headers: [] as string[],
  empties: [] as { sentence: string; link?: { href: string } }[],
  loadingCalls: [] as { file: string; shape?: string }[],
  storms: [{ storm_date: "2024-05-28", files: { warnings: null, power: null, internet: null } }] as Record<string, unknown>[],
  index: null as Record<string, unknown> | null,
  liveProps: [] as { newest?: string | null }[],
  // The Layout stub provides it, the ErrorState stub reads it: true when the error state renders under the layout.
  layoutContext: undefined as unknown as Context<boolean>,
  armed: true,
  // true: the area mocks render the real area components (the primary-region test only).
  real: false,
  live: null as unknown,
  pipeline: null as unknown,
  current: { path: "/method/data", route: { kind: "method", page: "data" } } as Current,
}));
vi.mock("./router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./router")>();
  return {
    ...actual,
    replace: (to: string) => {
      stub.replaced.push(to);
    },
  };
});
vi.mock("./shell/layout", async () => {
  const { createContext } = await import("preact");
  stub.layoutContext = createContext(false);
  return {
    Layout: (props: { children: unknown }) => {
      stub.layouts.push(props);
      return h(stub.layoutContext.Provider, { value: true }, props.children as ComponentChildren);
    },
  };
});
vi.mock("./shell/states", async () => {
  const { useContext } = await import("preact/hooks");
  return {
    ErrorState: (props: { error: { message: string } }) => {
      stub.shown.push({ ...props, inLayout: useContext(stub.layoutContext) });
      stub.log.push("error");
      return null;
    },
    EmptyState: (props: { sentence: string; link?: { href: string } }) => {
      stub.empties.push(props);
      return null;
    },
    PageHeader: (props: { title: string }) => {
      stub.headers.push(props.title);
      return null;
    },
    LoadingState: (props: { file: string; shape?: string }) => {
      stub.loadingCalls.push(props);
      return null;
    },
  };
});
vi.mock("./state/route", () => ({ useRoute: () => stub.current }));
vi.mock("./state/index", () => ({
  useIndex: () => stub.index ?? { status: "ready", data: { storms: stub.storms }, showLoading: false, retry() {}, now: new Date() },
}));
vi.mock("./state/live", () => ({
  useLive: () => {
    stub.log.push("live");
    return stub.live ?? { status: "loading", showLoading: false, retry() {} };
  },
}));
vi.mock("./storms/map/live-map", () => ({ LiveMap: () => null }));
vi.mock("./live/live-view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./live/live-view")>();
  return {
    ...actual,
    LiveView: (props: { newest?: string | null }) => {
      stub.liveProps.push(props);
      return actual.LiveView(props);
    },
  };
});
vi.mock("./storms/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./storms/workspace")>();
  return { ...actual, Workspace: (props: Parameters<typeof actual.Workspace>[0]) => (stub.real ? actual.Workspace(props) : null) };
});
vi.mock("./method/method", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./method/method")>();
  return {
    Method: (props: Parameters<typeof actual.Method>[0]) => {
      stub.log.push("method");
      if (stub.armed) throw new Error("boom");
      return stub.real ? actual.Method(props) : null;
    },
  };
});
vi.mock("./state/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./state/pipeline")>();
  return { ...actual, usePipeline: () => stub.pipeline ?? { status: "loading", showLoading: false, retry() {} } };
});
vi.mock("./pipeline/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pipeline/pipeline")>();
  return {
    Pipeline: (props: Parameters<typeof actual.Pipeline>[0]) => {
      stub.log.push("pipeline");
      return stub.real ? actual.Pipeline(props) : null;
    },
  };
});
vi.mock("./scorecard/scorecard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./scorecard/scorecard")>();
  return { Scorecard: (props: Parameters<typeof actual.Scorecard>[0]) => (stub.real ? actual.Scorecard(props) : null) };
});
vi.mock("./try/try", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./try/try")>();
  return { ...actual, TryIt: (props: Parameters<typeof actual.TryIt>[0]) => (stub.real ? actual.TryIt(props) : null) };
});

interface FakeNode {
  nodeType: number;
  tagName: string;
  data?: string;
  childNodes: FakeNode[];
  parentNode: FakeNode | null;
  [key: string]: unknown;
}

function makeFakeNode(tag: string, text = ""): FakeNode {
  const el: FakeNode = {
    nodeType: tag === "#text" ? 3 : 1,
    tagName: tag.toUpperCase(),
    data: text,
    childNodes: [],
    parentNode: null,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    style: {},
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
    appendChild(child: FakeNode) {
      el.childNodes.push(child);
      child.parentNode = el;
      return child;
    },
    insertBefore(child: FakeNode, ref: FakeNode | null) {
      const at = ref ? el.childNodes.indexOf(ref) : -1;
      if (at >= 0) el.childNodes.splice(at, 0, child);
      else el.childNodes.push(child);
      child.parentNode = el;
      return child;
    },
    removeChild(child: FakeNode) {
      const at = el.childNodes.indexOf(child);
      if (at >= 0) el.childNodes.splice(at, 1);
      child.parentNode = null;
      return child;
    },
  };
  return el;
}

// jsdom is not installed, so the count walks the fake tree instead of calling document.querySelectorAll.
function countPrimaryRegions(node: FakeNode): number {
  const own = node["data-primary-region"] !== undefined ? 1 : 0;
  return own + node.childNodes.reduce((total, child) => total + countPrimaryRegions(child), 0);
}

const HAIL_NOW = (
  JSON.parse(readFileSync(fileURLToPath(new URL("./live/fixtures/hail.json", import.meta.url)), "utf8")) as {
    now: Record<string, unknown>;
  }
).now;
const STORM = {
  storm_date: "2024-05-28",
  report_count: 5,
  max_size_in: 1.5,
  report_source: "wcm",
  max_mesh_mm: 40,
  scored_reports: 5,
  excluded_reports: 0,
  table: [],
  parcel_total: null,
  files: { swath: "s", reports: "r", pairs: "p", zip_counts: null, warnings: null, power: null, internet: null },
};
const INDEX = {
  storms: [STORM],
  confidence: "radar-estimated hail size",
  run_time: "2024-06-01T00:00:00Z",
  package_version: "0.1.0",
  radius_km_default: 5,
  radius_km_max: 20,
  sources: [],
};

describe("primary region (US-06.1)", () => {
  const AREA_ROUTES = ["/live", "/storms/2024-05-28/score", "/scorecard/table", "/try/tune", "/method/data", "/pipeline/runs"];
  let host: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("document", {
      createElement: (tag: string) => makeFakeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeNode(tag),
      createTextNode: (text: string) => makeFakeNode("#text", text),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    // The real useLoad and usePolledLoad hooks read window timers; fetch never settles, so every load stays pending.
    vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval, addEventListener() {}, removeEventListener() {} });
    setFetch(hangUntilAbort);
    host = makeFakeNode("div") as unknown as HTMLElement;
    vi.spyOn(console, "error").mockImplementation(() => {});
    stub.real = true;
    stub.armed = false;
    stub.storms = [STORM];
    stub.index = { status: "ready", data: INDEX, showLoading: false, retry() {}, now: new Date(Date.parse(INDEX.run_time) + 3_600_000) };
    stub.live = {
      status: "ready",
      data: { now: HAIL_NOW, swath: null, reports: null, warnings: null, notes: [] },
      showLoading: false,
      retry() {},
    };
    stub.pipeline = {
      status: "ready",
      data: { confidence: "c", run_time: "2024-06-01T00:00:00Z", package_version: "0.1.0", runs: [], archive: null, sources: [] },
      showLoading: false,
      retry() {},
      now: new Date("2024-06-01T01:00:00Z"),
    };
  });
  afterEach(async () => {
    await act(() => render(null, host));
    setFetch(null);
    stub.real = false;
    stub.armed = true;
    stub.storms = [{ storm_date: "2024-05-28", files: { warnings: null, power: null, internet: null } }];
    stub.index = null;
    stub.live = null;
    stub.pipeline = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(AREA_ROUTES)("%s renders exactly one [data-primary-region] (US-06.1)", async (path) => {
    stub.current = { path, route: match(path) };

    await act(() => render(h(App, null), host));
    await act(async () => {});

    expect(countPrimaryRegions(host as unknown as FakeNode)).toBe(1);
  });
});

describe("App", () => {
  let host: HTMLElement;
  const mount = () => act(() => render(h(App, null), host));

  beforeEach(() => {
    vi.useFakeTimers();
    // The node test environment has no DOM: `render` only compares its host with `document`.
    vi.stubGlobal("document", {});
    host = { firstChild: null, childNodes: [], namespaceURI: "http://www.w3.org/1999/xhtml" } as unknown as HTMLElement;
    vi.spyOn(console, "error").mockImplementation(() => {});
    stub.layouts.length = 0;
    stub.log.length = 0;
    stub.replaced.length = 0;
    stub.shown.length = 0;
    stub.headers.length = 0;
    stub.empties.length = 0;
    stub.loadingCalls.length = 0;
    stub.storms = [{ storm_date: "2024-05-28", files: { warnings: null, power: null, internet: null } }];
    stub.index = null;
    stub.liveProps.length = 0;
    stub.armed = true;
    stub.current = { path: "/method/data", route: { kind: "method", page: "data" } };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("the layout wraps the page body in an AreaBoundary keyed by the path", async () => {
    stub.armed = false;
    await mount();

    const body = stub.layouts.at(-1)?.children as VNode<{ resetKey: string }>;
    expect(body.type).toBe(AreaBoundary);
    expect(body.props.resetKey).toBe("/method/data");
  });

  it("an unknown route renders the Page not found heading and a link to /live (US-04.3)", async () => {
    stub.current = { path: "/nope", route: { kind: "not-found" } };
    await mount();

    expect(stub.headers).toEqual(["Page not found"]);
    expect(stub.empties.at(-1)?.link?.href).toBe("/live");
  });

  it("a page that throws shows the error state under the layout", async () => {
    await mount();

    expect(stub.shown.at(-1)?.error.message).toBe("page: Error: boom");
    expect(stub.shown.at(-1)?.inLayout).toBe(true);
  });

  it("a new path clears the error state and renders the new page", async () => {
    await mount();
    stub.current = { path: "/pipeline/runs", route: { kind: "pipeline", view: "runs" } };

    await mount();

    expect(stub.log.at(-1)).toBe("pipeline");
  });

  it("warns about old storm data after 36 h, and not before or on a page without it", async () => {
    const at = (hours: number) => ({
      status: "ready",
      data: { ...INDEX, run_time: "2026-12-20T14:00:00Z" },
      showLoading: false,
      retry() {},
      now: new Date(Date.parse("2026-12-20T14:00:00Z") + hours * 3_600_000),
    });
    vi.stubGlobal("document", {
      createElementNS: (_ns: string, tag: string) => makeFakeNode(tag),
      createTextNode: () => makeFakeNode("#text"),
    });
    host = makeFakeNode("div") as unknown as HTMLElement;
    const note = () => {
      const body = stub.layouts.at(-1)?.children as VNode<{ children: unknown[] }>;
      const shown = body.props.children[0] as VNode<{ children: unknown }> | null;
      return shown === null ? null : [shown.props.children].flat().join("");
    };
    stub.current = { path: "/scorecard/table", route: { kind: "scorecard", view: "table" } };
    stub.index = at(36);
    await mount();
    expect(note()).toBeNull();
    stub.index = at(49);
    await mount();
    expect(note()).toContain("2 d ago");
    stub.current = { path: "/method/data", route: { kind: "method", page: "data" } };
    await mount();
    expect(note()).toBeNull();
    stub.index = null;
  });

  it("redirects bare /storms to the newest storm date that has an impact layer", async () => {
    stub.storms = [
      {
        storm_date: "2026-08-28",
        files: { swath: "s", reports: "r", pairs: "p", zip_counts: null, warnings: null, power: null, internet: null },
      },
      {
        storm_date: "2025-05-01",
        files: {
          swath: "s",
          reports: "r",
          pairs: "p",
          zip_counts: null,
          warnings: null,
          power: "storms/2025-05-01/power.json",
          internet: null,
        },
      },
    ];
    stub.current = { path: "/storms", route: { kind: "redirect-latest" } };

    await mount();

    expect(stub.replaced).toEqual(["/storms/2025-05-01/map"]);
  });

  it("replaces / with /live", async () => {
    stub.current = { path: "/", route: { kind: "redirect-live" } };

    await mount();

    expect(stub.replaced).toEqual(["/live"]);
  });

  it("renders the live view with newest=null when storms.json fails, and passes newest storm_date when ready (US-01.1, US-01.5)", async () => {
    stub.index = { status: "error", error: { message: "storms.json: HTTP 500" }, showLoading: false, retry() {} };
    stub.current = { path: "/live", route: { kind: "live" } };

    await mount();

    expect(stub.log.at(-1)).toBe("live");
    expect(stub.shown).toEqual([]);
    expect((stub.layouts.at(-1) as unknown as { active: string; storms?: unknown }).active).toBe("live");
    expect((stub.layouts.at(-1) as unknown as { storms?: unknown }).storms).toBeUndefined();
    expect(stub.liveProps.at(-1)?.newest).toBeNull();

    stub.index = null;
    await mount();
    expect(stub.liveProps.at(-1)?.newest).toBe("2024-05-28");
    expect((stub.layouts.at(-1) as unknown as { storms?: unknown }).storms).toEqual(stub.storms);
  });

  it("passes explicit table shape to LoadingState in ScorePane", async () => {
    const { ScorePane } = await import("./storms/score-pane");
    const { resetRadiusKm } = await import("./state/radius");
    resetRadiusKm();
    setFetch(hangUntilAbort);
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    const storm = {
      storm_date: "2024-05-28",
      report_count: 1,
      max_size_in: 1.5,
      report_source: "wcm" as const,
      max_mesh_mm: 40,
      scored_reports: 1,
      excluded_reports: 0,
      table: [],
      parcel_total: null,
      files: { swath: "s", reports: "r", pairs: "storms/2024-05-28/pairs.json", zip_counts: null, warnings: null, power: null, internet: null },
    };
    try {
      await act(() =>
        render(
          h(ScorePane, { storm, reports: { status: "loading", retry: () => {} } }),
          host,
        ),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(stub.loadingCalls.at(-1)).toEqual({ file: "pairs.json", shape: "table" });
    } finally {
      await act(() => render(null, host));
      setFetch(null);
      resetRadiusKm();
    }
  });
});

describe("ReceiptChip & ScopeDrawer accessibility", () => {
  it("coordinates ReceiptChip single-open state and clamps fixed coordinates", async () => {
    const { ReceiptChip, openReceiptChip, getActiveReceiptChipId, clampPopoverPosition } = await import(
      "./shell/receipt-chip"
    );
    expect(typeof openReceiptChip).toBe("function");
    expect(typeof getActiveReceiptChipId).toBe("function");
    openReceiptChip("chip-a");
    expect(getActiveReceiptChipId()).toBe("chip-a");
    openReceiptChip("chip-b");
    expect(getActiveReceiptChipId()).toBe("chip-b");
    openReceiptChip(null);
    expect(getActiveReceiptChipId()).toBeNull();
    expect(typeof ReceiptChip).toBe("function");

    // Near left edge of 390px mobile screen: clamps left to >= 8
    const leftClamped = clampPopoverPosition(
      { top: 100, bottom: 124, left: 12, right: 80 },
      { width: 320, height: 160 },
      { width: 390, height: 844 },
    );
    expect(leftClamped.left).toBe(8);
    expect(leftClamped.top).toBe(130);

    // Near bottom edge: flips above trigger
    const bottomFlipped = clampPopoverPosition(
      { top: 760, bottom: 784, left: 200, right: 360 },
      { width: 300, height: 160 },
      { width: 1280, height: 800 },
    );
    expect(bottomFlipped.top).toBe(594);

    // Scrolled trigger above top of viewport: clamps top to >= 8
    const scrolledAbove = clampPopoverPosition(
      { top: -60, bottom: -36, left: 200, right: 360 },
      { width: 300, height: 160 },
      { width: 1280, height: 800 },
    );
    expect(scrolledAbove.top).toBe(8);
  });

  it("wraps Tab focus inside ScopeDrawer when open", async () => {
    const { trapDrawerTab } = await import("./shell/modal-focus");
    const focused: string[] = [];
    const first = { tagName: "BUTTON", closest: () => null, focus: () => focused.push("first") };
    const last = { tagName: "A", closest: () => null, focus: () => focused.push("last") };
    const root = {
      querySelectorAll: () => [first, last],
      contains: (el: unknown) => el === first || el === last,
    } as unknown as HTMLElement;

    vi.stubGlobal("document", { activeElement: last });
    let prevented = false;
    trapDrawerTab(
      { key: "Tab", shiftKey: false, preventDefault: () => { prevented = true; } } as unknown as KeyboardEvent,
      root,
      true,
    );
    expect(prevented).toBe(true);
    expect(focused).toEqual(["first"]);
  });

  it("renders Stamp mobile date button with aria-expanded, aria-controls, and chevron", async () => {
    const { Stamp } = await import("./storms/stamp");
    const storm = {
      storm_date: "2024-05-28",
      report_count: 5,
      max_size_in: 1.5,
      report_source: "wcm" as const,
      max_mesh_mm: 40,
      scored_reports: 5,
      excluded_reports: 0,
      table: [],
      parcel_total: null,
      files: {
        swath: "s",
        reports: "r",
        pairs: "p",
        zip_counts: null,
        warnings: null,
        power: null,
        internet: null,
      },
    };
    const vnode = Stamp({
      storm,
      reports: { status: "loading", showLoading: false, retry: () => {} },
      step: null,
      indexReceipt: {
        storm_date: "2024-05-28",
        sources: [],
        confidence: "c",
        run_time: "2024-06-01T00:00:00Z",
        package_version: "0.1.0",
      },
      datesOpen: true,
      onOpenDates: () => {},
    } as never) as VNode<Record<string, unknown>>;
    const children = vnode.props["children"] as VNode<Record<string, unknown>>[];
    const btn = children[0]!;
    expect(btn.props["aria-expanded"]).toBe(true);
    expect(btn.props["aria-controls"]).toBe("storms-scope");
  });

  it("clears stale MapPane pick synchronously on storm switch and preserves step in Workspace Map tab href", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { pathname: "/storms/2024-05-28/map" },
    });
    const { isPickForStorm } = await import("./storms/map-pane");
    expect(typeof isPickForStorm).toBe("function");
    expect(
      isPickForStorm(
        { date: "2024-05-28", lngLat: [-95.36, 29.76], coveringMm: 25.4, nearest: null },
        "2024-05-28",
      ),
    ).toBe(true);
    expect(
      isPickForStorm(
        { date: "2024-05-28", lngLat: [-95.36, 29.76], coveringMm: 25.4, nearest: null },
        "2025-05-01",
      ),
    ).toBe(false);
    expect(isPickForStorm(null, "2024-05-28")).toBe(false);

    const { stormTabItems } = await vi.importActual<typeof import("./storms/workspace")>("./storms/workspace");
    expect(typeof stormTabItems).toBe("function");
    const items = stormTabItems("2024-05-28", 64);
    expect(items.find((t: { id: string; href: string }) => t.id === "map")?.href).toBe("/storms/2024-05-28/map/64");
    expect(items.find((t: { id: string; href: string }) => t.id === "parcels")?.href).toBe("/storms/2024-05-28/parcels");
  });

  it("invalidates pairs-all cache when runTime transitions from empty string and wires DataPane receipts", async () => {
    const { setFetch } = await import("./data/fetch");
    const { clearFileCache, useAllFiles } = await import("./state/pairs-all");
    const { DataPane, FileItem } = await import("./storms/data-pane");
    clearFileCache();

    let fetches = 0;
    const sampleReceipt = {
      storm_date: "2024-05-28",
      sources: [{ source: "spc", product: "daily", file: "240528.csv" }],
      confidence: "radar-estimated hail size; literature skill HSS about 0.38 at 30 mm against dense ground truth (Ortega 2018)",
      run_time: "2024-06-01T12:00:30Z",
      package_version: "0.1.0",
    };

    setFetch(async (url) => {
      fetches += 1;
      if (String(url).split("?")[0]!.endsWith("reports.geojson")) {
        return new Response(
          JSON.stringify({ type: "FeatureCollection", receipt: sampleReceipt, features: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).split("?")[0]!.endsWith("pairs.json")) {
        return new Response(
          JSON.stringify({
            receipt: sampleReceipt,
            storm_date: "2024-05-28",
            radius_km_default: 5,
            radius_km_max: 20,
            edge_margin_m: 1110,
            classes: [
              {
                threshold_mm: 19.05,
                threshold_in: 0.75,
                label: "a",
                swath_km2: 10,
                unverifiable_km2: Array.from({ length: 21 }, () => 0),
              },
            ],
            reports: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: fetches }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    vi.stubGlobal("document", {});
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    const host = { firstChild: null, childNodes: [], namespaceURI: "http://www.w3.org/1999/xhtml" } as unknown as HTMLElement;

    let currentRunTime = "";
    function CacheProbe() {
      useAllFiles(["storms/2024-05-28/swath.geojson"], (v) => v, currentRunTime);
      return null;
    }

    await act(() => render(h(CacheProbe, null), host));
    await act(async () => {});
    expect(fetches).toBe(1);

    // Transition from "" to a non-empty runTime must clear cache and refetch even for same path if re-requested,
    // and transitioning back from non-empty to "" must also clear cache.
    currentRunTime = "2024-06-01T12:00:30Z";
    await act(() => render(h(CacheProbe, null), host));
    await act(async () => {});
    expect(fetches).toBe(2);

    currentRunTime = "";
    await act(() => render(h(CacheProbe, null), host));
    await act(async () => {});
    expect(fetches).toBe(3);

    // Render DataPane and verify reports.geojson and pairs.json receive receipt chips once ready
    const storm = {
      storm_date: "2024-05-28",
      report_count: 1,
      max_size_in: 1.0,
      report_source: "wcm" as const,
      max_mesh_mm: 30,
      scored_reports: 1,
      excluded_reports: 0,
      table: [],
      parcel_total: null,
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
    const fileItems: { name: string; receipt: unknown }[] = [];
    const links: { href?: string; children?: unknown }[] = [];
    function DataProbe() {
      const vnode = DataPane({
        storm,
        runTime: sampleReceipt.run_time,
        reports: {
          status: "ready",
          data: { type: "FeatureCollection", receipt: sampleReceipt, features: [] },
          retry: () => {},
        },
        power: { status: "ready", data: null, retry: () => {} },
        internet: { status: "ready", data: null, retry: () => {} },
        fips: "48201",
        onCounty: () => {},
      }) as VNode;
      const walk = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          node.forEach(walk);
          return;
        }
        const v = node as VNode<{ name?: string; receipt?: unknown; href?: string; children?: unknown }>;
        if (v.type === FileItem && v.props.name) {
          fileItems.push({ name: v.props.name, receipt: v.props.receipt });
        }
        if (typeof v.props?.href === "string") {
          links.push({ href: v.props.href, children: v.props.children });
        }
        if (v.props?.children) walk(v.props.children);
      };
      walk(vnode);
      return null;
    }

    await act(() => render(h(DataProbe, null), host));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await act(() => render(h(DataProbe, null), host));

    const reportsItem = fileItems.filter((item) => item.name === "reports.geojson").at(-1);
    const pairsItem = fileItems.filter((item) => item.name === "pairs.json").at(-1);
    expect(reportsItem?.receipt).toEqual(sampleReceipt);
    expect(pairsItem?.receipt).toEqual(sampleReceipt);
    expect(links.some((l) => l.href === "/try/run" && l.children === "Run")).toBe(true);
    setFetch(null);

    const { eagleiYearsFor, odinWindowDays, odinSyncCommandFor, cliSequence } = await import("./try/cli-commands");
    expect(eagleiYearsFor("2024-12-31")).toEqual(["2024", "2025"]);
    expect(odinWindowDays("2026-04-04")).toEqual(["2026-04-04", "2026-04-05", "2026-04-06"]);
    expect(odinSyncCommandFor("2026-04-04")).toContain("derived/odin/odin-2026-04-04.parquet");
    const cliLines = cliSequence({
      date: storm.storm_date,
      radius: 5,
      parcels: true,
      warnings: true,
      internet: true,
      power: "eaglei",
    });
    // publish stops on a fresh clone without the candidate CSV
    expect(cliLines.slice(0, 2)).toEqual(["uv run hailprint index", "uv run hailprint candidates"]);
    expect(cliLines).toContain("uv run hailprint score 2024-05-28 --radius-km 5");
    expect(cliLines).toContain("uv run hailprint warnings 2024-05-28");
    expect(cliLines).toContain("uv run hailprint eaglei 2024");
    expect(cliLines).toContain("uv run hailprint power 2024-05-28");
    expect(cliLines).toContain("uv run hailprint internet 2024-05-28");
    expect(cliLines).toContain("uv run hailprint publish 2024-05-28 --with-internet");

    const { Run, commandsFor } = await import("./try/run");
    const runCmds = commandsFor("2024-05-28", 5, undefined, "eaglei");
    expect(runCmds).toContain("uv run hailprint warnings 2024-05-28");
    expect(runCmds).toContain("uv run hailprint eaglei 2024");
    expect(runCmds).toContain("uv run hailprint power 2024-05-28");
    expect(runCmds).toContain("uv run hailprint internet 2024-05-28");
    const odinRunCmds = commandsFor(
      "2026-04-04",
      5,
      { ...storm, storm_date: "2026-04-04", files: { ...storm.files, power: "storms/2026-04-04/power.json" } },
      "odin",
    );
    expect(odinRunCmds).not.toContain("uv run hailprint eaglei 2026");
    expect(
      odinRunCmds.some((line) => line.includes("derived/odin/odin-2026-04-04.parquet")),
    ).toBe(true);
    const unknownPowerRunCmds = commandsFor(
      "2026-04-04",
      5,
      { ...storm, storm_date: "2026-04-04", files: { ...storm.files, power: "storms/2026-04-04/power.json" } },
      null,
    );
    expect(unknownPowerRunCmds).not.toContain("uv run hailprint power 2026-04-04");

    // Mount Run component behaviorally and verify CLI command list and CSV export controls
    const { resetRadiusKm } = await import("./state/radius");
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
    const makeEl = (tag: string, text = ""): FakeDomNode => {
      const el: FakeDomNode = {
        nodeType: tag === "#text" ? 3 : 1,
        tagName: tag.toUpperCase(),
        data: text,
        childNodes: [],
        firstChild: null,
        parentNode: null,
        namespaceURI: "http://www.w3.org/1999/xhtml",
        style: {},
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
      };
      return el;
    };
    const domText = (n: FakeDomNode): string =>
      n.nodeType === 3 ? String(n.data ?? "") : n.childNodes.map(domText).join("");

    try {
      clearFileCache();
      resetRadiusKm();
      setFetch(async () =>
        new Response(
          JSON.stringify({
            receipt: sampleReceipt,
            radius_km_default: 5,
            radius_km_max: 20,
            edge_margin_m: 1110,
            classes: [
              {
                threshold_mm: 19.05,
                threshold_in: 0.75,
                label: "a",
                swath_km2: 10,
                unverifiable_km2: Array.from({ length: 21 }, () => 0),
              },
            ],
            reports: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      vi.stubGlobal("document", {
        createElement: (tag: string) => makeEl(tag),
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        createTextNode: (text: string) => makeEl("#text", text),
        addEventListener: () => {},
        removeEventListener: () => {},
      });
      const runHost = makeEl("div");
      await act(() =>
        render(
          h(Run, {
            index: {
              confidence: sampleReceipt.confidence,
              run_time: sampleReceipt.run_time,
              package_version: sampleReceipt.package_version,
              radius_km_default: 5,
              storms: [storm],
            },
          }),
          runHost as unknown as HTMLElement,
        ),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const runText = domText(runHost);
      expect(runText).toContain("Commands");
      expect(runText).toContain("uv run hailprint ingest 2024-05-28");
      expect(runText).toContain("uv run hailprint score 2024-05-28 --radius-km 5");
      expect(runText).toContain("cd site && npm run dev");
      expect(runText).toContain("Download table CSV");
      await act(() => render(null, runHost as unknown as HTMLElement));

      // While pairs.json is pending, Run uses index.radius_km_max instead of DEFAULT_MAX_RADIUS_KM
      clearFileCache();
      resetRadiusKm();
      setFetch(() => new Promise(() => {}));
      const pendingHost = makeEl("div");
      const findInputs = (n: FakeDomNode, out: FakeDomNode[] = []): FakeDomNode[] => {
        if (n.tagName === "INPUT" && n["type"] === "range") out.push(n);
        for (const c of n.childNodes) findInputs(c, out);
        return out;
      };
      await act(() =>
        render(
          h(Run, {
            index: {
              confidence: sampleReceipt.confidence,
              run_time: "2024-06-02T00:00:00Z",
              package_version: sampleReceipt.package_version,
              radius_km_default: 5,
              radius_km_max: 14,
              storms: [storm],
            },
          }),
          pendingHost as unknown as HTMLElement,
        ),
      );
      const pendingSlider = findInputs(pendingHost)[0];
      expect(pendingSlider?.["max"]).toBe(14);
      await act(() => render(null, pendingHost as unknown as HTMLElement));
    } finally {
      setFetch(null);
      clearFileCache();
      resetRadiusKm();
      vi.unstubAllGlobals();
    }

    const { Footer } = await import("./shell/footer");
    const { TopBar } = await import("./shell/top-bar");
    const { ThemeToggle } = await import("./shell/theme-toggle");
    const { CAVEAT } = await import("./shell/caveat");

    const footerTree = Footer() as VNode<{ class?: string; children?: unknown }>;
    expect(footerTree.type).toBe("footer");
    expect(footerTree.props.class).toBe("site-footer");

    const walk = (node: unknown, out: VNode[] = []): VNode[] => {
      if (!node || typeof node !== "object") return out;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, out);
        return out;
      }
      const v = node as VNode<{ children?: unknown }>;
      out.push(v);
      if (v.props?.children) walk(v.props.children, out);
      return out;
    };

    const footerNodes = walk(footerTree);
    expect(footerNodes.some((n) => n.type === "p" && (n.props as { class?: string }).class === "caveat" && n.props.children === CAVEAT)).toBe(true);
    const sourceLink = footerNodes.find((n) => n.type === "a");
    expect(sourceLink).toBeDefined();
    expect((sourceLink!.props as { target?: string; rel?: string }).target).toBe("_blank");
    expect((sourceLink!.props as { target?: string; rel?: string }).rel).toBe("noopener noreferrer");
    expect(footerNodes.some((n) => typeof n.type === "function")).toBe(false);
    expect(footerNodes.some((n) => n.type === "fieldset" || n.type === "input")).toBe(false);

    const { Breadcrumb } = await import("./shell/breadcrumb");
    const topBarTree = TopBar({
      routePath: "/storms/2099-01-01/map",
      storms: [storm],
      isDesktop: true,
      navExpanded: false,
      onToggleNav: () => {},
    });
    const topBarNodes = walk(topBarTree);
    expect(topBarNodes.filter((n) => n.type === ThemeToggle)).toHaveLength(1);
    const breadcrumbNode = topBarNodes.find((n) => n.type === Breadcrumb);
    expect(breadcrumbNode).toBeDefined();
    expect((breadcrumbNode!.props as { storms?: unknown }).storms).toEqual([storm]);

    // Real Layout renders TopBar, RouteSidebar, and puts <Footer /> inside <main> so .shell keeps <= 2 resting children
    const { Layout: RealLayout } = await vi.importActual<typeof import("./shell/layout")>("./shell/layout");
    const layoutHost = makeEl("div");
    vi.stubGlobal("document", {
      activeElement: null,
      createElement: (tag: string) => makeEl(tag),
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (text: string) => makeEl("#text", text),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      location: { pathname: "/live" },
    });
    try {
      await act(() =>
        render(
          h(RealLayout, { active: "live", routePath: "/live", children: h("div", { id: "probe" }) }),
          layoutHost as unknown as HTMLElement,
        ),
      );
      const shellNode = layoutHost.childNodes.find((n) => n["class"] === "shell");
      expect(shellNode).toBeDefined();
      const shellChildren = shellNode!.childNodes;
      expect(shellChildren.some((n) => n.tagName === "FOOTER")).toBe(false);
      const mainEl = shellChildren.find((n) => n.tagName === "MAIN");
      expect(mainEl).toBeDefined();
      const hasFooterInsideMain = (node: FakeDomNode): boolean =>
        node.tagName === "FOOTER" || node.childNodes.some(hasFooterInsideMain);
      expect(hasFooterInsideMain(mainEl!)).toBe(true);
    } finally {
      await act(() => render(null, layoutHost as unknown as HTMLElement));
      vi.unstubAllGlobals();
    }
  });
});


describe("App invalid step (S-06)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    stub.current = { path: "/method/data", route: { kind: "method", page: "data" } };
    stub.replaced.length = 0;
  });

  it("replaces a step that does not exist with the address of the default step", async () => {
    vi.stubGlobal("document", { title: "", createElement: (t: string) => makeFakeNode(t), createElementNS: (_n: string, t: string) => makeFakeNode(t), createTextNode: (t: string) => makeFakeNode("#text", t) });
    stub.replaced.length = 0;
    stub.current = { path: "/storms/2024-05-28/map/999", route: { kind: "storms", date: "2024-05-28", tab: "map", step: null } };
    const host = makeFakeNode("div");
    await act(() => render(h(App, {}), host as unknown as HTMLElement));
    await act(async () => {});
    expect(stub.replaced).toEqual(["/storms/2024-05-28/map"]);
    await act(() => render(null, host as unknown as HTMLElement));
  });
});
