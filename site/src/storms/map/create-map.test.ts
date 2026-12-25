import { readFileSync } from "node:fs";
import { validateStyleMin, type StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { hexRgb } from "../../impact/power";
import { fakeElement } from "../../test/fake-element";
import { GLYPHS_URL, basemapLabelLayers, basemapLayers, spriteUrl } from "./basemap";
import { createMap } from "./create-map";
import { oklchToHex, token } from "./layers";
import { LOAD_TIMEOUT_MS } from "./when-loaded";

const stub = vi.hoisted(() => {
  type Handler = (event: object) => void;
  /** The Map methods `createMap` and `whenLoaded` use. `emit` visits a snapshot of the listeners, as MapLibre does. */
  class FakeMap {
    static instances: FakeMap[] = [];
    readonly listeners = new Map<string, Set<Handler>>();
    readonly remove = vi.fn();
    readonly addControl = vi.fn();
    constructor(readonly options: unknown) {
      FakeMap.instances.push(this);
    }
    on(type: string, listener: Handler) {
      this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
      return this;
    }
    once(type: string, listener: Handler) {
      const wrapper: Handler = (event) => {
        this.off(type, wrapper);
        listener(event);
      };
      return this.on(type, wrapper);
    }
    off(type: string, listener: Handler) {
      this.listeners.get(type)?.delete(listener);
      return this;
    }
    emit(type: string, event: object = {}) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    }
    listening(type: string) {
      return this.listeners.get(type)?.size ?? 0;
    }
  }
  class FakeMarker {
    static instances: FakeMarker[] = [];
    static addToCalls = 0;
    static removeCalls = 0;
    lngLat: number[] = [];
    readonly element: { className: string; textContent: string; hidden: boolean };
    constructor(opts: { element: { className: string; textContent: string; hidden: boolean } }) {
      this.element = opts.element;
      this.element.className = this.element.className
        ? `${this.element.className} maplibregl-marker`
        : "maplibregl-marker";
      FakeMarker.instances.push(this);
    }
    setLngLat(lngLat: number[]) {
      this.lngLat = lngLat;
      return this;
    }
    addTo() {
      FakeMarker.addToCalls += 1;
      return this;
    }
    remove() {
      FakeMarker.removeCalls += 1;
      return this;
    }
    getElement() {
      return this.element;
    }
  }
  return { FakeMap, FakeMarker, hasBasemap: false };
});

vi.mock("maplibre-gl", () => ({
  Map: stub.FakeMap,
  Marker: stub.FakeMarker,
  NavigationControl: class {},
  addProtocol() {},
  setWorkerUrl() {},
}));

// The probe fetches the basemap file. Most tests run with no basemap, so the style is the paper one.
vi.mock("./basemap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./basemap")>()),
  probeBasemap: async () => stub.hasBasemap,
}));

/** The outcome of a promise, readable at any moment. */
function track<T>(promise: Promise<T>) {
  const state: { status: "pending" | "resolved" | "rejected"; value?: T; error?: unknown } = { status: "pending" };
  promise.then(
    (value) => {
      state.status = "resolved";
      state.value = value;
    },
    (error: unknown) => {
      state.status = "rejected";
      state.error = error;
    },
  );
  return state;
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Start `createMap` and wait until it has made its one map. */
async function start() {
  const state = track(createMap({} as HTMLElement, "light"));
  await advance(0);
  const [map, ...rest] = stub.FakeMap.instances;
  expect(rest).toEqual([]);
  return { state, map: map! };
}

describe("createMap", () => {
  let warn: MockInstance<typeof console.warn>;
  beforeEach(() => {
    vi.useFakeTimers();
    stub.FakeMap.instances.length = 0;
    stub.hasBasemap = false;
    // A tile error logs one warning. The spy keeps it out of the test output.
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }), setTimeout, clearTimeout, location: { origin: "http://site.test" } });
    vi.stubGlobal("document", {
      hidden: false,
      documentElement: {},
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "#ffffff" }));
  });
  afterEach(() => {
    warn.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("stays pending on a tile error, then a load resolves it with a handle over the map", async () => {
    const { state, map } = await start();
    const failure = new Error("503");

    map.emit("error", { error: failure, tile: {} });
    await advance(0);
    expect(state.status).toBe("pending");
    expect(warn).toHaveBeenCalledWith("map tile failed", failure);
    expect(map.remove).not.toHaveBeenCalled();

    map.emit("load");
    await advance(0);
    expect(state.status).toBe("resolved");
    expect(state.value?.map).toBe(map);
    expect(state.value?.basemap).toBe(false);
    expect(map.remove).not.toHaveBeenCalled();
    expect(map.addControl).toHaveBeenCalledTimes(1);
  });

  it("rejects on an error without a tile and removes the map once", async () => {
    const { state, map } = await start();
    const failure = new Error("style is broken");

    map.emit("error", { error: failure });
    await advance(0);

    expect(state.status).toBe("rejected");
    expect(state.error).toBe(failure);
    expect(map.remove).toHaveBeenCalledTimes(1);
    expect(map.listening("load")).toBe(0);
    expect(map.listening("error")).toBe(0);
  });

  it("rejects when no load comes within LOAD_TIMEOUT_MS and removes the map once", async () => {
    const { state, map } = await start();

    await advance(LOAD_TIMEOUT_MS - 1);
    expect(state.status).toBe("pending");
    expect(map.remove).not.toHaveBeenCalled();

    await advance(1);
    expect(state.status).toBe("rejected");
    expect(state.error).toEqual(new Error(`map did not load in ${LOAD_TIMEOUT_MS} ms`));
    expect(map.remove).toHaveBeenCalledTimes(1);
  });

  it("sandwiches thematic layers between basemap geometry and haloed labels when basemap is present", async () => {
    expect(GLYPHS_URL).toBe("/basemap/fonts/{fontstack}/{range}.pbf");
    expect(spriteUrl("light")).toBe("http://site.test/basemap/sprites/v4/light");
    expect(spriteUrl("dark")).toBe("http://site.test/basemap/sprites/v4/dark");

    const tokenValues: Record<string, string> = {
      "--bg": "#f7f6f2",
      "--surface": "#ffffff",
      "--surface-muted": "#efede6",
      "--border": "#e2dfd5",
      "--water": "#e4eae8",
      "--road-major": "#cfcbc0",
      "--text": "#1f1e1b",
      "--text-muted": "#4a4840",
      "--report": "#1f5a7a",
      "--warn-sv": "#8a5300",
      "--warn-to": "#a3175f",
      "--warn-ff": "#0a6b73",
      "--hail-1": "#c7e9b4",
      "--hail-2": "#7fcdbb",
      "--hail-3": "#41b6c4",
      "--hail-4": "#1d91c0",
      "--hail-5": "#225ea8",
      "--hail-6": "#253494",
      "--hail-7": "#081d58",
      "--out-1": "#fee5d9",
      "--out-2": "#fcae91",
      "--out-3": "#fb6a4a",
      "--out-4": "#de2d26",
      "--out-5": "#a50f15",
      "--net-1": "#eff3ff",
      "--net-2": "#bdd7e7",
      "--net-3": "#6baed6",
      "--net-4": "#3182bd",
      "--net-5": "#08519c",
    };
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: (name: string) => tokenValues[name] ?? "#000000",
    }));

    const geomLayers = basemapLayers("light");
    const waterLayer = geomLayers.find((l) => l.id === "water") as { paint?: Record<string, unknown> } | undefined;
    expect(waterLayer?.paint?.["fill-color"]).toBe("#e4eae8");
    const highwayLayer = geomLayers.find((l) => l.id === "roads_highway") as { paint?: Record<string, unknown> } | undefined;
    expect(highwayLayer?.paint?.["line-color"]).toBe("#cfcbc0");
    expect(geomLayers.every((l) => l.type !== "symbol")).toBe(true);

    const labelLayers = basemapLabelLayers("light") as { id: string; type: string; paint?: Record<string, unknown> }[];
    expect(labelLayers.length).toBeGreaterThan(0);
    expect(labelLayers.every((l) => l.type === "symbol")).toBe(true);
    const labelIds = labelLayers.map((l) => l.id);
    expect(labelIds).toContain("places_locality");
    expect(labelIds).toContain("roads_shields");
    for (const excluded of [
      "pois",
      "address_label",
      "roads_oneway",
      "roads_labels_minor",
      "earth_label_islands",
      "places_country",
    ]) {
      expect(labelIds).not.toContain(excluded);
    }
    const locality = labelLayers.find((l) => l.id === "places_locality");
    expect(locality?.paint?.["text-color"]).toBe("#1f1e1b");
    expect(locality?.paint?.["text-halo-color"]).toBe("#f7f6f2");

    stub.hasBasemap = true;
    const { state, map } = await start();
    map.emit("load");
    await advance(0);
    expect(state.status).toBe("resolved");
    expect(state.value?.basemap).toBe(true);

    const style = (
      map.options as { style: StyleSpecification }
    ).style;
    expect(validateStyleMin(style)).toEqual([]);
    expect(style.glyphs).toBe("http://site.test/basemap/fonts/{fontstack}/{range}.pbf");
    expect(style.sprite).toBe("http://site.test/basemap/sprites/v4/light");

    const ids = style.layers.map((l) => l.id);
    const waterIdx = ids.indexOf("water");
    const powerFillIdx = ids.indexOf("power-fill");
    const swathTopIdx = ids.indexOf("swath-fill-63.5");
    const localityIdx = ids.indexOf("places_locality");
    const warningsSvIdx = ids.indexOf("warnings-sv");
    expect(waterIdx).toBeGreaterThan(0);
    expect(waterIdx).toBeLessThan(powerFillIdx);
    expect(powerFillIdx).toBeLessThan(swathTopIdx);
    expect(swathTopIdx).toBeLessThan(localityIdx);
    expect(localityIdx).toBeLessThan(warningsSvIdx);
  });

  it("preserves sandwiched basemap layer order and updates sprite on setTheme", async () => {
    stub.hasBasemap = true;
    const { state, map } = await start();
    const style = (map.options as { style: { layers: { id: string; source?: string }[] } }).style;
    const liveLayers = [...style.layers];
    const setSprite = vi.fn();
    Object.assign(map, {
      setPaintProperty: vi.fn(),
      getStyle: () => ({ layers: [...liveLayers] }),
      removeLayer: (id: string) => {
        const idx = liveLayers.findIndex((l) => l.id === id);
        if (idx >= 0) liveLayers.splice(idx, 1);
      },
      addLayer: (layer: { id: string; source?: string }, beforeId?: string) => {
        const idx = beforeId ? liveLayers.findIndex((l) => l.id === beforeId) : -1;
        if (idx >= 0) liveLayers.splice(idx, 0, layer);
        else liveLayers.push(layer);
      },
      setSprite,
    });

    map.emit("load");
    await advance(0);
    const handle = state.value!;
    handle.setTheme("dark");
    handle.setTheme("light");

    expect(setSprite).toHaveBeenNthCalledWith(1, "http://site.test/basemap/sprites/v4/dark");
    expect(setSprite).toHaveBeenNthCalledWith(2, "http://site.test/basemap/sprites/v4/light");

    const ids = liveLayers.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.indexOf("water")).toBeLessThan(ids.indexOf("power-fill"));
    expect(ids.indexOf("swath-fill-63.5")).toBeLessThan(ids.indexOf("places_locality"));
    expect(ids.indexOf("places_locality")).toBeLessThan(ids.indexOf("warnings-sv"));
  });

  it("omits glyphs, sprite, and basemap layers when probeBasemap resolves false", async () => {
    stub.hasBasemap = false;
    const { state, map } = await start();
    map.emit("load");
    await advance(0);
    expect(state.value?.basemap).toBe(false);
    const style = (
      map.options as {
        style: { glyphs?: string; sprite?: string; sources: Record<string, unknown>; layers: { id: string; source?: string }[] };
      }
    ).style;
    expect(style.glyphs).toBeUndefined();
    expect(style.sprite).toBeUndefined();
    expect(style.sources["basemap"]).toBeUndefined();
    expect(style.layers.some((l) => l.source === "basemap")).toBe(false);
    expect(validateStyleMin(style as unknown as StyleSpecification)).toEqual([]);
  });

  it("probeBasemap returns true only for a non-HTML 200 response, memoizes successful probes, and clears cache after a failed probe", async () => {
    const actual = await vi.importActual<typeof import("./basemap")>("./basemap");
    actual.resetBasemapProbeForTests();
    const okFetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => "application/octet-stream" },
    });
    vi.stubGlobal("fetch", okFetch);
    expect(await actual.probeBasemap()).toBe(true);
    expect(await actual.probeBasemap()).toBe(true);
    expect(okFetch).toHaveBeenCalledTimes(1);

    actual.resetBasemapProbeForTests();
    const retryFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "text/html; charset=utf-8" },
      })
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => "application/octet-stream" },
      });
    vi.stubGlobal("fetch", retryFetch);
    expect(await actual.probeBasemap()).toBe(false);
    expect(await actual.probeBasemap()).toBe(true);
    expect(retryFetch).toHaveBeenCalledTimes(2);

    actual.resetBasemapProbeForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: false,
        headers: { get: () => "application/octet-stream" },
      }),
    );
    expect(await actual.probeBasemap()).toBe(false);

    actual.resetBasemapProbeForTests();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("network down")));
    expect(await actual.probeBasemap()).toBe(false);
  });

  it("observes container with ResizeObserver, disconnects on destroy, skips setTheme no-op, and supports navigation: false", async () => {
    const observed: Element[] = [];
    let disconnected = 0;
    let resizeCallback: (() => void) | null = null;
    class FakeResizeObserver {
      constructor(cb: () => void) {
        resizeCallback = cb;
      }
      observe(el: Element) {
        observed.push(el);
      }
      disconnect() {
        disconnected += 1;
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const container = {} as HTMLElement;
    const state = track(createMap(container, "light", { navigation: false }));
    await advance(0);
    const [map] = stub.FakeMap.instances;
    const resize = vi.fn();
    const setPaintProperty = vi.fn();
    Object.assign(map!, { resize, setPaintProperty });

    map!.emit("load");
    await advance(0);
    expect(state.status).toBe("resolved");
    const handle = state.value!;

    expect(map!.addControl).not.toHaveBeenCalled();

    expect(observed).toEqual([container]);
    expect(resizeCallback).not.toBeNull();
    resizeCallback!();
    expect(resize).toHaveBeenCalledTimes(1);

    handle.setTheme("light");
    expect(setPaintProperty).not.toHaveBeenCalled();

    handle.setTheme("dark");
    const countAfterDark = setPaintProperty.mock.calls.length;
    expect(countAfterDark).toBeGreaterThan(0);
    handle.setTheme("dark");
    expect(setPaintProperty.mock.calls.length).toBe(countAfterDark);

    handle.destroy();
    expect(disconnected).toBe(1);
  });

  it("converts oklch() CSS custom properties to #rrggbb hex strings for MapLibre style validation", async () => {
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: () => "oklch(0.46 0.11 236)",
    }));
    expect(oklchToHex("oklch(0.972 0.008 258)")).toMatch(/^#[0-9a-f]{6}$/);
    expect(token("--primary")).toMatch(/^#[0-9a-f]{6}$/);
    const { map } = await start();
    const style = (map.options as { style: StyleSpecification }).style;
    expect(validateStyleMin(style)).toEqual([]);
  });

  it("normalizes LightningCSS lab() tokens, validates MapLibre style, feeds hexRgb, and keeps theme switches idempotent (US-01.1, US-01.4)", async () => {
    const lightTokens: Record<string, string> = {
      "--bg": "lab(96.7304% -.513285 -2.97188)",
      "--text": "lab(8.26392% -.742577 -7.89793)",
      "--text-muted": "lab(32.6442% -1.114 -8.02775)",
      "--surface": "lab(99.0615% -.261664 -1.48883)",
      "--border": "lab(85.4572% -.922233 -5.55018)",
      "--report": "lab(40.1143% 59.6761 45.0277)",
      "--warn-sv": "lab(40.4802% 21.5733 60.3275)",
      "--warn-to": "lab(34.9174% 56.6023 -11.0666)",
      "--warn-ff": "lab(40.5096% -27.4936 -12.5739)",
    };
    const darkTokens: Record<string, string> = {
      ...lightTokens,
      "--bg": "lab(4.01855% -.360526 -4.00815)",
      "--text": "lab(93.5983% -.512779 -2.97157)",
      "--text-muted": "lab(72.1133% -.964701 -5.91025)",
    };
    let active = lightTokens;
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: (name: string) => active[name] ?? "lab(50% 0 0)",
    }));

    expect(token("--bg")).toBe("#f2f6fb");
    expect(hexRgb(token("--text-muted"))).toEqual([70, 78, 89]);

    const { state, map } = await start();
    const setPaintProperty = vi.fn();
    Object.assign(map, { setPaintProperty });
    const style = (map.options as { style: StyleSpecification }).style;
    expect(validateStyleMin(style)).toEqual([]);

    map.emit("load");
    await advance(0);
    expect(state.status).toBe("resolved");
    const handle = state.value!;

    active = darkTokens;
    expect(token("--bg")).toBe("#0a0f15");
    expect(hexRgb(token("--text-muted"))).toEqual([171, 178, 187]);

    handle.setTheme("dark");
    const callsAfterDark = setPaintProperty.mock.calls.length;
    expect(callsAfterDark).toBeGreaterThan(0);
    expect(setPaintProperty).toHaveBeenCalledWith("paper", "background-color", "#0a0f15");
    handle.setTheme("dark");
    expect(setPaintProperty.mock.calls.length).toBe(callsAfterDark);
  });

  it("normalizes CSS Color 4 lab, oklch, rgb, and hex boundary forms and preserves sentinels (US-01.2, US-01.3)", () => {
    expect(oklchToHex("lab(0% 0 0)")).toBe("#000000");
    expect(oklchToHex("lab(100% 0 0)")).toBe("#ffffff");
    expect(oklchToHex("lab(81.4946% .427455 5.35632)")).toBe("#cfcac0");
    expect(oklchToHex("lab(50% 40% -20% / 0.8)")).toBe("#b750a3");
    expect(oklchToHex("oklch(97.2% 0.008 258)")).toBe("#f2f6fb");
    expect(oklchToHex("oklch(50% 50% 180deg / 0.5)")).toBe("#008368");
    expect(oklchToHex("#abc")).toBe("#aabbcc");
    expect(oklchToHex("#abcd")).toBe("#aabbcc");
    expect(oklchToHex("#F2F6FB80")).toBe("#f2f6fb");
    expect(oklchToHex("rgb(242, 246, 251)")).toBe("#f2f6fb");
    expect(oklchToHex("rgba(242, 246, 251, 0.5)")).toBe("#f2f6fb");
    expect(oklchToHex("rgb(242 246 251 / 50%)")).toBe("#f2f6fb");
    expect(oklchToHex("rgb(100% 0% 50%)")).toBe("#ff0080");

    expect(oklchToHex("light--unknown")).toBe("light--unknown");
    expect(oklchToHex("currentColor")).toBe("currentColor");
    expect(oklchToHex("lab(nan 0 0)")).toBe("lab(nan 0 0)");
    expect(oklchToHex("lab(50 0 0 / bad)")).toBe("lab(50 0 0 / bad)");
    expect(oklchToHex("#12345")).toBe("#12345");
  });

  it("parses scientific notation, CSS Color 4 none keywords, and clamped channels in oklchToHex", () => {
    expect(oklchToHex("oklch(0.5 1.2e-5 0)")).toMatch(/^#[0-9a-f]{6}$/);
    expect(oklchToHex("oklch(0.5 1.2e-5 0)")).toBe(oklchToHex("oklch(0.5 0.000012 0)"));
    expect(oklchToHex("oklch(0.5 0.1 1E-4deg)")).toMatch(/^#[0-9a-f]{6}$/);
    expect(oklchToHex("oklch(0.5 0.1 1E-4deg)")).toBe(oklchToHex("oklch(0.5 0.1 0.0001deg)"));

    const oklchNeutral = oklchToHex("oklch(0.5 0 0)");
    expect(oklchNeutral).toMatch(/^#[0-9a-f]{6}$/);
    expect(oklchToHex("oklch(0.5 0 none)")).toBe(oklchNeutral);
    const labNeutral = oklchToHex("lab(50% 0 0)");
    expect(labNeutral).toMatch(/^#[0-9a-f]{6}$/);
    expect(oklchToHex("lab(50% 0 none / none)")).toBe(labNeutral);
    expect(oklchToHex("rgb(255 0 none / none)")).toBe("#ff0000");
    expect(oklchToHex("rgb(none, 0, 0)")).toBe("rgb(none, 0, 0)");

    expect(oklchToHex("oklch(0.5 -0.2 0)")).toBe(oklchToHex("oklch(0.5 0 0)"));
    expect(oklchToHex("oklch(-0.5 0.2 0)")).toBe(oklchToHex("oklch(0 0.2 0)"));
    expect(oklchToHex("lab(0% 50 0)")).toBe("#000000");
    expect(oklchToHex("lab(-20% 50 0)")).toBe("#000000");
    expect(oklchToHex("lab(100% 50 -50)")).toBe("#ffffff");
    expect(oklchToHex("lab(120% 50 0)")).toBe("#ffffff");
  });

  it("reuses county and warning Marker instances in place across slider steps without DOM churn (M5, US-03.1)", async () => {
    stub.FakeMarker.instances.length = 0;
    stub.FakeMarker.addToCalls = 0;
    stub.FakeMarker.removeCalls = 0;
    vi.stubGlobal("document", {
      documentElement: {},
      createElement: fakeElement,
    });
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: () => "#5f6b7a",
    }));

    const mapStub = {
      isStyleLoaded: () => true,
      getZoom: () => 10,
      on() {},
      getSource: () => ({ setData() {} }),
      setLayoutProperty() {},
      setPaintProperty() {},
      hasImage: () => false,
      addImage() {},
      removeImage() {},
      getStyle: () => ({ layers: [] }),
      removeLayer() {},
      addLayer() {},
      remove() {},
    };
    const { makeHandle } = await import("./create-map");
    const handle = makeHandle(mapStub as never, false, "light");

    const outlines = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          properties: { fips: "48201", name: "Harris" },
          geometry: {
            type: "MultiPolygon" as const,
            coordinates: [[[[-95.8, 29.5], [-95.0, 29.5], [-95.0, 30.1], [-95.8, 30.1], [-95.8, 29.5]]]],
          },
        },
      ],
    };
    const receipt = {
      storm_date: "2024-05-28",
      sources: [],
      confidence: "radar-estimated hail size",
      run_time: "2026-10-26T23:02:33Z",
      package_version: "0.1.0",
    };
    const power = {
      receipt,
      window: { start: "2024-05-28T12:00:00Z", step_minutes: 15 as const, steps: 192 as const },
      source: "eaglei" as const,
      utilities: null,
      counties: [
        { fips: "48201", name: "Harris", customers: 1000, out: Array.from({ length: 192 }, (_, i) => (i === 60 ? 100 : 250)) },
      ],
    };
    const warnings = {
      type: "FeatureCollection" as const,
      receipt,
      features: [
        {
          type: "Feature" as const,
          properties: {
            phenomena: "SV" as const,
            significance: "W" as const,
            event_label: "Severe Thunderstorm Warning",
            eventid: 1,
            polygon_begin: "2024-05-28T12:00:00Z",
            polygon_end: "2024-05-29T03:15:00Z",
            product_id: "p1",
          },
          geometry: {
            type: "MultiPolygon" as const,
            coordinates: [[[[-95.6, 29.6], [-95.2, 29.6], [-95.2, 29.9], [-95.6, 29.9], [-95.6, 29.6]]]],
          },
        },
        {
          type: "Feature" as const,
          properties: {
            phenomena: "TO" as const,
            significance: "W" as const,
            event_label: "Tornado Warning",
            eventid: 2,
            polygon_begin: "2024-05-29T03:15:00Z",
            polygon_end: "2024-05-30T12:00:00Z",
            product_id: "p2",
          },
          geometry: {
            type: "MultiPolygon" as const,
            coordinates: [[[[-95.5, 29.7], [-95.1, 29.7], [-95.1, 30.0], [-95.5, 30.0], [-95.5, 29.7]]]],
          },
        },
      ],
    };

    handle.setCounties(outlines);
    handle.setFill("power", power, 60);
    handle.setWarnings(warnings, "2024-05-28", 60);
    expect(stub.FakeMarker.instances).toHaveLength(2);
    expect(stub.FakeMarker.addToCalls).toBe(2);
    expect(stub.FakeMarker.removeCalls).toBe(0);
    expect(stub.FakeMarker.instances[0]!.element.textContent).toBe("Harris 10.0%");
    expect(stub.FakeMarker.instances[1]!.element.textContent).toBe("SV");
    expect(stub.FakeMarker.instances[1]!.element.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["maplibregl-marker", "warning-tag", "warning-tag-sv"]),
    );

    // Scrubbing to step 61 switches SV -> TO in place while preserving maplibregl-marker with zero DOM churn
    handle.setFill("power", power, 61);
    handle.setWarnings(warnings, "2024-05-28", 61);
    expect(stub.FakeMarker.instances).toHaveLength(2);
    expect(stub.FakeMarker.addToCalls).toBe(2);
    expect(stub.FakeMarker.removeCalls).toBe(0);
    expect(stub.FakeMarker.instances[0]!.element.textContent).toBe("Harris 25.0%");
    expect(stub.FakeMarker.instances[1]!.element.textContent).toBe("TO");
    const reusedClasses = stub.FakeMarker.instances[1]!.element.className.split(/\s+/);
    expect(reusedClasses).toEqual(expect.arrayContaining(["maplibregl-marker", "warning-tag", "warning-tag-to"]));
    expect(reusedClasses).not.toContain("warning-tag-sv");
  });
});

describe("Content security policy (O-06)", () => {
  it("limits form posts, takes no script from a blob, and names no basemap host", () => {
    const config = JSON.parse(readFileSync(new URL("../../../../vercel.json", import.meta.url), "utf8")) as {
      headers: { headers: { key: string; value: string }[] }[];
    };
    const csp = config.headers[0]!.headers.find((header) => header.key === "Content-Security-Policy")!.value;
    const directives = Object.fromEntries(csp.split("; ").map((part) => [part.split(" ")[0], part]));
    expect(directives["form-action"]).toBe("form-action 'self'");
    expect(directives["script-src"]).toBe("script-src 'self'");
    expect(directives["worker-src"]).toBe("worker-src 'self' blob:");
    expect(csp).not.toContain("protomaps.github.io");
  });
});
