import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MAX_RADIUS_KM, clampRadiusKm, getRadiusKm, indexMaxRadiusKm, resetRadiusKm, setRadiusKm } from "./radius";

describe("radius store and indexMaxRadiusKm", () => {
  afterEach(() => {
    resetRadiusKm();
  });

  it("reads radius_km_max from index when present and falls back to DEFAULT_MAX_RADIUS_KM", () => {
    expect(indexMaxRadiusKm({ radius_km_max: 0 })).toBe(0);
    expect(indexMaxRadiusKm({ radius_km_max: 12 })).toBe(12);
    expect(indexMaxRadiusKm({ radius_km_max: 25 })).toBe(25);
    expect(indexMaxRadiusKm({})).toBe(DEFAULT_MAX_RADIUS_KM);
  });

  it("clamps and updates the shared radius within [0, max]", () => {
    expect(getRadiusKm()).toBe(5);
    expect(clampRadiusKm(25, 12)).toBe(12);
    expect(clampRadiusKm(-3, 12)).toBe(0);
    expect(clampRadiusKm(Number.NaN, 12)).toBeNull();
    setRadiusKm(18, 15);
    expect(getRadiusKm()).toBe(15);
  });
});
