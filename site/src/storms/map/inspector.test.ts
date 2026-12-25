import type { ComponentChild, VNode } from "preact";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Receipt, ReportsFile, WarningsFile } from "../../data/types";
import { getPinState, resetPinStore } from "../../state/pin";
import { InspectorView, WarningsSection } from "./inspector";

type Node = VNode<Record<string, unknown>>;

function findAll(node: ComponentChild, match: (vnode: Node) => boolean, out: Node[] = []): Node[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child as ComponentChild, match, out);
    return out;
  }
  if (node === null || typeof node !== "object") return out;
  const vnode = node as Node;
  if (match(vnode)) out.push(vnode);
  if ((vnode.type as unknown) === WarningsSection) {
    return findAll((vnode.type as (p: Record<string, unknown>) => ComponentChild)(vnode.props), match, out);
  }
  return findAll(vnode.props["children"] as ComponentChild, match, out);
}

function textOf(node: ComponentChild): string {
  if (Array.isArray(node)) return node.map((child) => textOf(child as ComponentChild)).join(" ");
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node !== "object") return String(node);
  const vnode = node as Node;
  if ((vnode.type as unknown) === WarningsSection) {
    return textOf((vnode.type as (p: Record<string, unknown>) => ComponentChild)(vnode.props));
  }
  return textOf(vnode.props["children"] as ComponentChild);
}

const receipt: Receipt = {
  storm_date: "2024-05-28",
  sources: [{ source: "NOAA MRMS", product: "MESH_Max_1440min", file: "2024-05-28.grib2" }],
  confidence: "Radar-estimated hail size. Literature skill: HSS about 0.38 at 30 mm.",
  run_time: "2024-05-29T12:00:00Z",
  package_version: "0.1.0",
};

describe("InspectorView out-of-metro guard", () => {
  beforeEach(() => {
    resetPinStore();
  });

  it("disables Pin point and shows Outside 8-county metro for coordinates outside METRO_BBOX", () => {
    const tree = InspectorView({
      pick: {
        lngLat: [-97.7431, 30.2672],
        coveringMm: null,
        nearest: null,
      },
      receipt,
      power: null,
      internet: null,
      step: 0,
      fips: "48201",
      onCounty: () => {},
      onClose: () => {},
    });

    const text = textOf(tree);
    expect(text).toContain("Outside 8-county metro");
    expect(text).not.toContain("Open in Point check");

    const buttons = findAll(tree, (v) => v.type === "button");
    const pinButton = buttons.find((b) => textOf(b).includes("Pin point"));
    expect(pinButton).toBeDefined();
    expect(pinButton!.props["disabled"]).toBe(true);

    (pinButton!.props["onClick"] as () => void)();
    expect(getPinState().pin).toBeNull();
  });

  it.each([
    ["in the county", [-95.4, 29.7], true, "0", false],
    ["past the report area", [-95.36, 28.95], true, "no data", true],
    ["without the county outline", [-95.4, 29.7], false, "no data", false],
  ] as const)("reads a count of 0 reports %s", (_name, lngLat, outline, count, note) => {
    const ring = [[-95.9, 29.5], [-95.0, 29.5], [-95.0, 30.1], [-95.9, 30.1], [-95.9, 29.5]];
    const tree = InspectorView({
      pick: { lngLat: [...lngLat], coveringMm: null, nearest: null },
      receipt,
      reports: { type: "FeatureCollection", receipt, features: [] },
      harris: outline
        ? {
            type: "FeatureCollection",
            features: [{ type: "Feature", properties: {}, geometry: { type: "MultiPolygon", coordinates: [[ring]] } }],
          }
        : null,
      power: null,
      internet: null,
      step: 0,
      fips: "48201",
      onCounty: () => {},
      onClose: () => {},
    });
    const text = textOf(tree).replace(/\s+/g, " ");
    expect(text).toContain(`none \u00b7 ${count} within 5 km`);
    expect(text.includes("SPC report area ends 50 km from Harris County")).toBe(note);
  });

  it.each([
    ["no data", null],
    ["none", { type: "FeatureCollection", receipt, features: [] } satisfies ReportsFile],
  ] as const)("reads the nearest report as %s in the view and the field note", (word, reports) => {
    const copied: string[] = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: async (t: string) => void copied.push(t) } });
    const tree = InspectorView({
      pick: { lngLat: [-95.4, 29.7], coveringMm: null, nearest: null },
      receipt,
      reports,
      power: null,
      internet: null,
      step: 0,
      fips: "48201",
      onCounty: () => {},
      onClose: () => {},
    });
    expect(textOf(tree).replace(/\s+/g, " ")).toContain(`Nearest report ${word}`);
    const [copy] = findAll(tree, (v) => v.type === "button" && textOf(v).includes("Copy field note"));
    (copy!.props["onClick"] as () => void)();
    expect(copied[0]).toContain(`nearest SPC report ${word}.`);
    vi.unstubAllGlobals();
  });

  it("renders 5 km report count and nearby warnings within 5 km when inMetro is true (CR-05.2)", () => {
    const reports: ReportsFile = {
      type: "FeatureCollection",
      receipt,
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-95.3698, 29.7604] },
          properties: {
            id: 1,
            time: "2335",
            location: "Downtown",
            county: "Harris",
            state: "TX",
            size_in: 1.5,
          },
        },
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-95.38, 29.7604] },
          properties: {
            id: 2,
            time: "2340",
            location: "Midtown",
            county: "Harris",
            state: "TX",
            size_in: 1.25,
          },
        },
      ],
    };
    const warnings: WarningsFile = {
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
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [-95.36, 29.75],
                  [-95.3, 29.75],
                  [-95.3, 29.8],
                  [-95.36, 29.8],
                  [-95.36, 29.75],
                ],
              ],
            ],
          },
        },
      ],
    };

    const tree = InspectorView({
      pick: {
        lngLat: [-95.3698, 29.7604],
        coveringMm: null,
        nearest: {
          feature: reports.features[0]!,
          km: 0,
        },
      },
      receipt,
      reports,
      warnings,
      power: null,
      internet: null,
      step: 46,
      fips: "48201",
      onCounty: () => {},
      onClose: () => {},
    });

    const text = textOf(tree);
    expect(text).toContain("within 5 km");
    expect(text).toContain("Within 5 km");
    expect(text).not.toContain("Live status check");

    const copyButtons = findAll(tree, (v) => v.type === "button" && textOf(v).includes("Copy field note"));
    expect(copyButtons).toHaveLength(1);
    const copiedTexts: string[] = [];
    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          writeText: (t: string) => {
            copiedTexts.push(t);
            return Promise.reject(new Error("clipboard denied"));
          },
        },
      },
      configurable: true,
    });
    (copyButtons[0]!.props["onClick"] as () => void)();
    expect(copiedTexts).toHaveLength(1);
    expect(copiedTexts[0]).toContain("Hailprint point note — 2024-05-28");
    const copiedTree = InspectorView({
      pick: { lngLat: [-95.3698, 29.7604], coveringMm: null, nearest: null },
      receipt,
      power: null,
      internet: null,
      step: 46,
      fips: "48201",
      onCounty: () => {},
      onClose: () => {},
      copiedNote: true,
    } as never);
    expect(findAll(copiedTree, (v) => v.type === "button" && textOf(v).trim() === "Copied")).toHaveLength(1);
    const liveSpans = findAll(copiedTree, (v) => v.props["aria-live"] === "polite");
    expect(liveSpans).toHaveLength(1);
    expect(textOf(liveSpans[0])).toBe("Copied");
  });

  it("formats a plain-text point field note with coordinate, radar-estimated hail size, and receipt", async () => {
    const { formatPointFieldNote } = await import("./inspector");
    const note = formatPointFieldNote(
      {
        lngLat: [-95.3698, 29.7604],
        coveringMm: 25.4,
        nearest: null,
      },
      receipt,
    );
    expect(note).toContain("Hailprint point note — 2024-05-28 at (29.7604, -95.3698)");
    expect(note).toContain("radar-estimated hail size quarter (1.00 in)");
    expect(note).toContain("Radar-estimated hail size.");

    const uncovered = (lngLat: [number, number]) =>
      formatPointFieldNote({ lngLat, coveringMm: null, nearest: null }, receipt);
    expect(uncovered([-95.3698, 29.7604])).toContain("radar-estimated hail size below 0.75 in");
    // Galveston Island lies in the metro and outside the raster, so no size is known there
    expect(uncovered([-94.7977, 29.3013])).toContain("radar-estimated hail size outside Harris MESH crop");

    const noteWithReport = formatPointFieldNote(
      {
        lngLat: [-95.3698, 29.7604],
        coveringMm: 25.4,
        nearest: {
          km: 1.5,
          feature: {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-95.37, 29.76] },
            properties: {
              id: 1,
              time: "2345",
              location: "HOUSTON",
              county: "HARRIS",
              state: "TX",
              size_in: 1.25,
            },
          },
        },
      },
      receipt,
      {
        ...receipt,
        sources: [
          { source: "NOAA SPC", product: "Storm Events Database", file: "2024-05-28_hail.csv" },
        ],
      },
    );
    expect(noteWithReport).toContain("NOAA MRMS MESH_Max_1440min, NOAA SPC Storm Events Database");
  });
});


describe("the Jump buttons of the warnings list (U-10)", () => {
  const square = (dx: number): [number, number][][][] => [
    [
      [
        [-95.5 + dx, 29.7],
        [-95.3 + dx, 29.7],
        [-95.3 + dx, 29.9],
        [-95.5 + dx, 29.9],
        [-95.5 + dx, 29.7],
      ],
    ],
  ];
  const warning = (eventid: number, dx: number) => ({
    type: "Feature" as const,
    geometry: { type: "MultiPolygon" as const, coordinates: square(dx) },
    properties: {
      phenomena: "SV" as const,
      significance: "W" as const,
      event_label: "Severe thunderstorm",
      eventid,
      polygon_begin: "2024-05-28T22:30:00Z",
      polygon_end: "2024-05-28T23:15:00Z",
      product_id: `p${eventid}`,
    },
  });

  it("names each button by its warning, direct and within 5 km", () => {
    const file: WarningsFile = {
      type: "FeatureCollection",
      // the third square starts 0.02 degrees of longitude east of the point
      features: [warning(1, 0), warning(2, 0), warning(3, 0.12)],
      receipt: { storm_date: "2024-05-28", sources: [], confidence: "", run_time: "", package_version: "" },
    };
    const tree = WarningsSection({ point: [-95.4, 29.8], file, step: 0, onStep: () => {} });
    const names = findAll(tree, (v) => v.type === "button").map((b) => b.props["aria-label"]);
    expect(names).toEqual([
      "Jump to Severe thunderstorm SV #1",
      "Jump to Severe thunderstorm SV #2",
      "Jump to Severe thunderstorm SV #3",
    ]);
  });
});
