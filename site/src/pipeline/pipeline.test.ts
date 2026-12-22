import { expect, it } from "vitest";
import type { PipelineFile } from "../data/types";
import { publishFreshness, services } from "./pipeline";

const RUN_TIME = "2026-10-26T12:00:00Z";

const empty: PipelineFile = {
  confidence: "radar-estimated hail size",
  run_time: RUN_TIME,
  package_version: "0.1.0",
  runs: [],
  archive: null,
  sources: [],
};

const row = (source: string, product: string) => ({ source, product, storm_dates: ["2024-05-28"] });

/** The services of the file keyed by name. */
const state = (file: PipelineFile) =>
  Object.fromEntries(services(file).map((s) => [s.name, s.state]));

it("marks every service missing on an empty file", () => {
  expect(state(empty)).toEqual({
    "MESH archive": "missing",
    "SPC reports": "missing",
    "HCAD parcels": "missing",
    "IEM warnings": "missing",
    "EAGLE-I/ODIN": "missing",
    IODA: "missing",
  });
});

it("reads SPC from the product and other services from source", () => {
  expect(state({ ...empty, sources: [row("spc-daily", "preliminary hail reports")] })["SPC reports"]).toBe("present");
  expect(state({ ...empty, sources: [row("noaa-mrms-pds", "MESH_Max_1440min_00.50")] })["HCAD parcels"]).toBe("missing");
  expect(state({ ...empty, sources: [row("noaa-mrms-pds", "MESH_Max_1440min_00.50")] })["MESH archive"]).toBe("present");
  expect(state({ ...empty, sources: [row("hcad", "Parcels.gdb")] })["HCAD parcels"]).toBe("present");
  expect(state({ ...empty, sources: [row("iem", "sbw")] })["IEM warnings"]).toBe("present");
  expect(state({ ...empty, sources: [row("eaglei", "customers-out")] })["EAGLE-I/ODIN"]).toBe("present");
  expect(state({ ...empty, sources: [row("odin", "outages")] })["EAGLE-I/ODIN"]).toBe("present");
  expect(state({ ...empty, sources: [row("ioda", "ping-slash24")] }).IODA).toBe("present");
});

it("does not match partial substrings inside unrelated source or product words", () => {
  expect(state({ ...empty, sources: [row("geocoding", "addresses")] })["EAGLE-I/ODIN"]).toBe("missing");
  expect(state({ ...empty, sources: [row("siemens", "grid")] })["IEM warnings"]).toBe("missing");
  expect(state({ ...empty, sources: [row("iodata", "metrics")] }).IODA).toBe("missing");
  expect(state({ ...empty, sources: [row("radar", "hailstone")] })["SPC reports"]).toBe("missing");
  expect(state({ ...empty, sources: [row("hcad2", "parcels")] })["HCAD parcels"]).toBe("missing");
});

it("gives the publish age one state and never marks a source with it", () => {
  const h = 3_600_000;
  const at = (ms: number) => publishFreshness(RUN_TIME, new Date(Date.parse(RUN_TIME) + ms));
  expect([-60_000, 0, 26 * h, 26 * h + 1_000, 50 * h, 50 * h + 1_000].map(at)).toEqual([
    "fresh",
    "fresh",
    "fresh",
    "aging",
    "aging",
    "stale",
  ]);
  expect(publishFreshness("not-a-date", new Date(RUN_TIME))).toBe("stale");
  // A warnings file from one old storm date proves that the source is present, not that it is fresh.
  expect(state({ ...empty, sources: [row("iem", "sbw")] })["IEM warnings"]).toBe("present");
});
