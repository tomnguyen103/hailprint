import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { setFetch } from "../data/fetch";
import type { StormsIndex } from "../data/types";
import { clearFileCache } from "../state/pairs-all";
import { Run } from "./run";

interface Node {
  nodeType: number;
  data?: string;
  tagName: string;
  childNodes: Node[];
  parentNode: Node | null;
  insertBefore_: (child: Node, ref: Node | null) => Node;
  [key: string]: unknown;
}

function node(tag: string, data = ""): Node {
  const el: Node = {
    nodeType: tag === "#text" ? 3 : 1,
    tagName: tag.toUpperCase(),
    data,
    childNodes: [],
    parentNode: null,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    style: {},
    onclick: null,
    setAttribute: (k: string, v: unknown) => void (el[k] = v),
    removeAttribute: (k: string) => void delete el[k],
    addEventListener: (type: string, fn: unknown) => void (el[`on_${type}`] = fn),
    removeEventListener: (type: string) => void delete el[`on_${type}`],
    appendChild: (child: Node) => el.insertBefore_(child, null),
    insertBefore: (child: Node, ref: Node | null) => el.insertBefore_(child, ref),
    insertBefore_: (child: Node, ref: Node | null) => {
      child.parentNode?.childNodes.splice(child.parentNode.childNodes.indexOf(child), 1);
      const at = ref ? el.childNodes.indexOf(ref) : el.childNodes.length;
      el.childNodes.splice(at, 0, child);
      child.parentNode = el;
      return child;
    },
    removeChild: (child: Node) => {
      el.childNodes.splice(el.childNodes.indexOf(child), 1);
      child.parentNode = null;
      return child;
    },
  } as unknown as Node;
  return el;
}

const text = (n: Node): string => (n.nodeType === 3 ? String(n.data) : n.childNodes.map(text).join(""));
const all = (n: Node, tag: string): Node[] => [...(n.tagName === tag ? [n] : []), ...n.childNodes.flatMap((c) => all(c, tag))];

afterEach(() => {
  setFetch(null);
  clearFileCache();
  vi.unstubAllGlobals();
});

it("shows an alert when the score table cannot be built for the CSV (S-06)", async () => {
  vi.stubGlobal("document", {
    createElement: node,
    createElementNS: (_ns: string, tag: string) => node(tag),
    createTextNode: (value: string) => node("#text", value),
  });
  vi.stubGlobal("window", globalThis);
  // Passes the guard, but holds 1 of the 7 size classes, so the re-score throws.
  const pairs = {
    receipt: { storm_date: "2024-05-28", sources: [], confidence: "c", run_time: "2026-10-26T23:02:33Z", package_version: "0.1.0" },
    radius_km_default: 0,
    radius_km_max: 0,
    edge_margin_m: 1000,
    classes: [{ threshold_mm: 19.05, threshold_in: 0.75, label: "a", swath_km2: 1, unverifiable_km2: [0] }],
    reports: [],
  };
  setFetch(async () => new Response(JSON.stringify(pairs)));
  const index = {
    confidence: "c",
    run_time: "2026-10-26T23:02:33Z",
    package_version: "0.1.0",
    radius_km_default: 0,
    storms: [{ storm_date: "2024-05-28", files: { pairs: "storms/2024-05-28/pairs.json", power: null, warnings: null, internet: null, zip_counts: null } }],
  } as unknown as StormsIndex;
  const host = node("div");
  await act(() => render(h(Run, { index }), host as unknown as HTMLElement));
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
  const button = all(host, "BUTTON").find((b) => text(b) === "Download table CSV")!;
  await act(() => (button["on_click"] as (e: unknown) => void)({ type: "click" }));
  expect(all(host, "P").find((p) => p["role"] === "alert") && text(host)).toContain("No CSV. pairs.json: missing size class");
  await act(() => render(null, host as unknown as HTMLElement));
});
