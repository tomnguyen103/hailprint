import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SwathFile } from "../../data/types";
import { LiveMap } from "./live-map";

const fit = vi.fn();

// MapLibre is the boundary: every handle call is a spy, and `fit` is the one under test.
vi.mock("./create-map", () => {
  const calls = new Map<string, ReturnType<typeof vi.fn>>();
  const handle = new Proxy(
    { basemap: false },
    {
      get: (target, name: string) => {
        if (name === "basemap") return target.basemap;
        if (name === "fit") return fit;
        if (name === "then") return undefined;
        if (!calls.has(name)) calls.set(name, vi.fn());
        return calls.get(name);
      },
    },
  );
  return { createMap: () => Promise.resolve(handle) };
});

interface Node {
  childNodes: Node[];
  parentNode: Node | null;
  [key: string]: unknown;
}

/** The DOM parts that Preact needs to mount and update a tree. */
function node(tag: string): Node {
  const el: Node = {
    nodeType: tag === "#text" ? 3 : 1,
    localName: tag,
    childNodes: [],
    parentNode: null,
    style: {},
    namespaceURI: "http://www.w3.org/1999/xhtml",
    get firstChild() {
      return el.childNodes[0] ?? null;
    },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    insertBefore(child: Node, ref: Node | null) {
      child.parentNode?.childNodes.splice(child.parentNode.childNodes.indexOf(child), 1);
      const at = ref ? el.childNodes.indexOf(ref) : -1;
      el.childNodes.splice(at < 0 ? el.childNodes.length : at, 0, child);
      child.parentNode = el;
      return child;
    },
    appendChild(child: Node) {
      return (el["insertBefore"] as (c: Node, r: null) => Node)(child, null);
    },
    removeChild(child: Node) {
      el.childNodes.splice(el.childNodes.indexOf(child), 1);
      child.parentNode = null;
      return child;
    },
  };
  return el;
}

const swath = (west: number): SwathFile =>
  ({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: { type: "MultiPolygon", coordinates: [[[[west, 29], [west + 1, 29], [west + 1, 30], [west, 29]]]] },
      },
    ],
  }) as unknown as SwathFile;

describe("LiveMap camera (U-11)", () => {
  beforeEach(() => {
    fit.mockReset();
    vi.stubGlobal("document", {
      createElement: node,
      createElementNS: (_ns: string, tag: string) => node(tag),
      createTextNode: (data: string) => Object.assign(node("#text"), { data }),
    });
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("no network in this test")));
  });

  afterEach(() => vi.unstubAllGlobals());

  it("fits the first map and when a swath appears, and keeps the camera when the swath goes away", async () => {
    const host = node("div") as unknown as HTMLElement;
    const show = async (next: SwathFile | null) => {
      await act(async () => {
        render(h(LiveMap, { swath: next, reports: null, warnings: null }), host);
      });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    };
    await show(null);
    expect(fit).toHaveBeenCalledTimes(1);
    await show(swath(-96));
    expect(fit).toHaveBeenCalledTimes(2);
    await show(null);
    expect(fit).toHaveBeenCalledTimes(2);
    await show(swath(-95));
    expect(fit).toHaveBeenCalledTimes(3);
    await act(async () => render(null, host));
  });
});
