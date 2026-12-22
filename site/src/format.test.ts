import { expect, it } from "vitest";
import { metricText, reportCountText } from "./format";

it("renders a null metric as an en dash with the hidden text", () => {
  expect(metricText(null)).toEqual({ text: "\u2013", hidden: "undefined, zero denominator" });
  expect(metricText(0.5)).toEqual({ text: "0.50", hidden: null });
  expect(metricText(1)).toEqual({ text: "1.00", hidden: null });
});

it("names a missing report count and uses the singular for one report", () => {
  expect([null, 0, 1, 2].map(reportCountText)).toEqual(["no report count", "0 reports", "1 report", "2 reports"]);
});
