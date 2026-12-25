import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { StormsIndex } from "../data/types";
import { ALL_SCOPE, useScopeRows } from "./try";

vi.mock("../state/pairs-all", () => ({
  useAllFiles: () => ({ status: "loading", data: undefined, error: undefined, showLoading: false, retry: () => {} }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  [1, "pooled over 1 storm date"],
  [2, "pooled over 2 storm dates"],
])("names %i pooled storm dates (U-15)", async (count, text) => {
  vi.stubGlobal("document", {});
  const storms = Array.from({ length: count }, (_, i) => ({ storm_date: `2024-05-1${i}`, files: { pairs: "p" } }));
  const index = { run_time: "r", radius_km_default: 5, storms } as unknown as StormsIndex;
  let summary: string | undefined;
  function Probe() {
    summary = useScopeRows(index, ALL_SCOPE, 5).summary;
    return null;
  }
  const host = { nodeType: 1, childNodes: [], firstChild: null } as unknown as HTMLElement;
  await act(() => render(h(Probe, {}), host));
  expect(summary).toBe(text);
});
