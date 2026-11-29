import { expect, it } from "vitest";
import type { PipelineFile } from "../data/types";
import { services } from "./pipeline";

const RUN_TIME = "2026-10-26T12:00:00Z";
const NOW_FRESH = new Date("2026-10-26T12:00:00Z");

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
const state = (file: PipelineFile, now: Date = NOW_FRESH) =>
  Object.fromEntries(services(file, now).map((s) => [s.name, s.state]));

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
  expect(state({ ...empty, sources: [row("spc-daily", "preliminary hail reports")] })["SPC reports"]).toBe("fresh");
  expect(state({ ...empty, sources: [row("noaa-mrms-pds", "MESH_Max_1440min_00.50")] })["HCAD parcels"]).toBe("missing");
  expect(state({ ...empty, sources: [row("noaa-mrms-pds", "MESH_Max_1440min_00.50")] })["MESH archive"]).toBe("fresh");
  expect(state({ ...empty, sources: [row("hcad", "Parcels.gdb")] })["HCAD parcels"]).toBe("fresh");
  expect(state({ ...empty, sources: [row("iem", "sbw")] })["IEM warnings"]).toBe("fresh");
  expect(state({ ...empty, sources: [row("eaglei", "customers-out")] })["EAGLE-I/ODIN"]).toBe("fresh");
  expect(state({ ...empty, sources: [row("odin", "outages")] })["EAGLE-I/ODIN"]).toBe("fresh");
  expect(state({ ...empty, sources: [row("ioda", "ping-slash24")] }).IODA).toBe("fresh");
});

it("does not match partial substrings inside unrelated source or product words", () => {
  expect(state({ ...empty, sources: [row("geocoding", "addresses")] })["EAGLE-I/ODIN"]).toBe("missing");
  expect(state({ ...empty, sources: [row("siemens", "grid")] })["IEM warnings"]).toBe("missing");
  expect(state({ ...empty, sources: [row("iodata", "metrics")] }).IODA).toBe("missing");
  expect(state({ ...empty, sources: [row("radar", "hailstone")] })["SPC reports"]).toBe("missing");
  expect(state({ ...empty, sources: [row("hcad2", "parcels")] })["HCAD parcels"]).toBe("missing");
});

it("classifies present services by publish run_time age (<=26h fresh, <=50h aging, >50h stale)", () => {
  const withIem = { ...empty, sources: [row("iem", "sbw")] };
  const baseMs = new Date(RUN_TIME).getTime();
  const h = 3_600_000;

  expect(state(withIem, new Date(baseMs))["IEM warnings"]).toBe("fresh");
  expect(state(withIem, new Date(baseMs - 60_000))["IEM warnings"]).toBe("fresh");
  expect(state(withIem, new Date(baseMs + 26 * h))["IEM warnings"]).toBe("fresh");
  expect(state(withIem, new Date(baseMs + 26 * h + 1_000))["IEM warnings"]).toBe("aging");
  expect(state(withIem, new Date(baseMs + 50 * h))["IEM warnings"]).toBe("aging");
  expect(state(withIem, new Date(baseMs + 50 * h + 1_000))["IEM warnings"]).toBe("stale");
  expect(state({ ...withIem, run_time: "not-a-date" }, new Date(baseMs))["IEM warnings"]).toBe("stale");
  expect(state(withIem, new Date(baseMs + 60 * h))["HCAD parcels"]).toBe("missing");
});
