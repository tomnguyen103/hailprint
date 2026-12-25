import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataError } from "../data/types";
import { ErrorState, LoadingState } from "./states";

interface FakeDomNode {
  nodeType: number;
  tagName: string;
  data?: string;
  childNodes: FakeDomNode[];
  firstChild: FakeDomNode | null;
  parentNode: FakeDomNode | null;
  namespaceURI: string;
  style: Record<string, unknown>;
  [key: string]: unknown;
}

function makeFakeElement(tag: string, text = ""): FakeDomNode {
  const el: FakeDomNode = {
    nodeType: tag === "#text" ? 3 : 1,
    tagName: tag.toUpperCase(),
    data: text,
    childNodes: [],
    firstChild: null,
    parentNode: null,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    style: {},
    setAttribute(k: string, v: unknown) {
      el[k] = v;
    },
    addEventListener() {},
    removeAttribute(k: string) {
      delete el[k];
    },
    appendChild(child: FakeDomNode) {
      if (child.parentNode) {
        const i = child.parentNode.childNodes.indexOf(child);
        if (i >= 0) child.parentNode.childNodes.splice(i, 1);
      }
      el.childNodes.push(child);
      child.parentNode = el;
      el.firstChild = el.childNodes[0] ?? null;
      return child;
    },
    insertBefore(child: FakeDomNode, ref: FakeDomNode | null) {
      if (child.parentNode) {
        const i = child.parentNode.childNodes.indexOf(child);
        if (i >= 0) child.parentNode.childNodes.splice(i, 1);
      }
      const idx = ref ? el.childNodes.indexOf(ref) : -1;
      if (idx >= 0) el.childNodes.splice(idx, 0, child);
      else el.childNodes.push(child);
      child.parentNode = el;
      el.firstChild = el.childNodes[0] ?? null;
      return child;
    },
    removeChild(child: FakeDomNode) {
      const idx = el.childNodes.indexOf(child);
      if (idx >= 0) el.childNodes.splice(idx, 1);
      child.parentNode = null;
      el.firstChild = el.childNodes[0] ?? null;
      return child;
    },
  };
  return el;
}

function findDomNodes(root: FakeDomNode, match: (n: FakeDomNode) => boolean, out: FakeDomNode[] = []): FakeDomNode[] {
  if (match(root)) out.push(root);
  for (const child of root.childNodes) findDomNodes(child, match, out);
  return out;
}

function domText(node: FakeDomNode): string {
  if (node.nodeType === 3) return String(node.data ?? "");
  return node.childNodes.map(domText).join("");
}

describe("LoadingState (US-01.4, US-04.1, US-04.2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("document", {
      createElement: (tag: string) => makeFakeElement(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => makeFakeElement("#text", text),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("mounts status region empty initially and sets Load <file>… inside useEffect", async () => {
    const host = makeFakeElement("div");
    render(h(LoadingState, { file: "pairs.json" }), host as unknown as HTMLElement);
    const statusBefore = findDomNodes(host, (n) => n["role"] === "status")[0]!;
    expect(statusBefore).toBeDefined();
    expect(String(statusBefore["class"] ?? "")).toContain("visually-hidden");
    expect(domText(statusBefore)).toBe("");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(domText(statusBefore)).toBe("Load pairs.json…");

    const busy = findDomNodes(host, (n) => n["aria-busy"] === "true")[0]!;
    expect(busy).toBeDefined();
    expect(findDomNodes(busy, (n) => n === statusBefore)).toHaveLength(0);
    const blocks = findDomNodes(busy, (n) => String(n["class"] ?? "").includes("skeleton-block"));
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.every((b) => b["aria-hidden"] === "true")).toBe(true);

    await act(() => render(null, host as unknown as HTMLElement));
  });

  it("updates the status text when file changes", async () => {
    const host = makeFakeElement("div");
    await act(() => render(h(LoadingState, { file: "a.json" }), host as unknown as HTMLElement));
    expect(domText(findDomNodes(host, (n) => n["role"] === "status")[0]!)).toBe("Load a.json…");

    await act(() => render(h(LoadingState, { file: "b.json" }), host as unknown as HTMLElement));
    expect(domText(findDomNodes(host, (n) => n["role"] === "status")[0]!)).toBe("Load b.json…");

    await act(() => render(null, host as unknown as HTMLElement));
  });

  it("defaults to the table shape", async () => {
    const host = makeFakeElement("div");
    await act(() => render(h(LoadingState, { file: "a.json" }), host as unknown as HTMLElement));
    const busy = findDomNodes(host, (n) => n["aria-busy"] === "true")[0]!;
    expect(String(busy["class"] ?? "")).toContain("skeleton-table");
    await act(() => render(null, host as unknown as HTMLElement));
  });

  it.each(["table", "stats", "map", "text"] as const)("marks the %s shape with its class", async (shape) => {
    const host = makeFakeElement("div");
    await act(() => render(h(LoadingState, { file: "a.json", shape }), host as unknown as HTMLElement));
    const busy = findDomNodes(host, (n) => n["aria-busy"] === "true")[0]!;
    expect(String(busy["class"] ?? "")).toContain(`skeleton-${shape}`);
    expect(busy["aria-busy"]).toBe("true");
    await act(() => render(null, host as unknown as HTMLElement));
  });
});

describe("ErrorState (U-10)", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => makeFakeElement(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => makeFakeElement("#text", text),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("names the file in the accessible name of Retry", async () => {
    const host = makeFakeElement("div");
    await act(() => render(h(ErrorState, { error: new DataError("pairs.json", "HTTP 500"), onRetry: () => {} }), host as unknown as HTMLElement));
    const button = findDomNodes(host, (n) => n.tagName === "BUTTON")[0]!;
    expect(domText(button)).toBe("Retry");
    expect(button["aria-label"]).toBe("Retry pairs.json");
    await act(() => render(null, host as unknown as HTMLElement));
  });
});
