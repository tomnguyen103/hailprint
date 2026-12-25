import { describe, expect, it } from "vitest";
import { formatSignedFloat } from "./compare";

describe("formatSignedFloat", () => {
  it("prints no sign for a delta that rounds to zero (US-04.2)", () => {
    expect([-0.003, 0.003, -0.006, 0.006].map((v) => formatSignedFloat(v, 2))).toEqual(["0.00", "0.00", "-0.01", "+0.01"]);
  });
});
