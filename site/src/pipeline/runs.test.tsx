import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PipelineFile, PipelineRun } from "../data/types";
import { Pipeline } from "./pipeline";
import { Runs } from "./runs";

const mockPipelineState = {
  status: "ready" as "ready" | "loading" | "error",
  data: null as PipelineFile | null,
  error: undefined,
  now: new Date("2026-10-27T12:00:00Z"),
  showLoading: false,
  retry: () => {},
};

vi.mock("../state/pipeline", () => ({
  usePipeline: () => mockPipelineState,
}));

interface FakeDomNode {
  nodeType: number;
  tagName: string;
  data?: string;
  childNodes: FakeDomNode[];
  firstChild: FakeDomNode | null;
  parentNode: FakeDomNode | null;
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
    style: {
      setProperty(k: string, v: unknown) {
        (el.style as Record<string, unknown>)[k] = v;
      },
    },
    onclick: null,
    setAttribute(k: string, v: unknown) {
      el[k] = v;
    },
    removeAttribute(k: string) {
      delete el[k];
    },
    addEventListener(type: string, fn: (e?: unknown) => void) {
      el[`on_${type}`] = fn.bind(el);
    },
    removeEventListener(type: string) {
      delete el[`on_${type}`];
    },
    appendChild(child: FakeDomNode) {
      if (child.parentNode) {
        const prev = child.parentNode.childNodes;
        const i = prev.indexOf(child);
        if (i >= 0) prev.splice(i, 1);
      }
      el.childNodes.push(child);
      child.parentNode = el;
      el.firstChild = el.childNodes[0] ?? null;
      return child;
    },
    insertBefore(child: FakeDomNode, ref: FakeDomNode | null) {
      if (child.parentNode) {
        const prev = child.parentNode.childNodes;
        const i = prev.indexOf(child);
        if (i >= 0) prev.splice(i, 1);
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
    querySelectorAll() {
      return [];
    },
    focus() {},
  };
  return el;
}

function domText(node: FakeDomNode): string {
  if (node.nodeType === 3) return String(node.data ?? "");
  return node.childNodes.map(domText).join("");
}

function findDomNodes(root: FakeDomNode, match: (n: FakeDomNode) => boolean, out: FakeDomNode[] = []): FakeDomNode[] {
  if (match(root)) out.push(root);
  for (const child of root.childNodes) findDomNodes(child, match, out);
  return out;
}

function classOf(n: FakeDomNode): string {
  return String(n["class"] ?? n["className"] ?? "");
}

describe("Runs skipped_layers and Pipeline service freshness dots", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-27T12:00:00Z"));
    vi.stubGlobal("document", {
      createElement: (tag: string) => makeFakeElement(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => makeFakeElement("#text", text),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders Skipped summary column in Run log and detail note only when non-zero", async () => {
    const runs: PipelineRun[] = [
      {
        run_time: "2026-10-27T10:00:00Z",
        package_version: "0.2.0",
        storm_dates: ["2024-05-28"],
        file_count: 5,
        skipped_layers: { warnings: 1, power: 2, internet: 0 },
        commit: "0123456789ab-dirty",
      },
      {
        run_time: "2026-10-26T10:00:00Z",
        package_version: "0.2.0",
        storm_dates: ["2024-05-28"],
        file_count: 7,
        skipped_layers: { warnings: 0, power: 0, internet: 0 },
      },
      {
        run_time: "2026-10-25T10:00:00Z",
        package_version: "0.1.0",
        storm_dates: ["2024-05-28"],
        file_count: 4,
      },
    ];

    const host = makeFakeElement("div");
    await act(() => render(h(Runs, { runs }), host as unknown as HTMLElement));

    const headers = findDomNodes(host, (n) => n.tagName === "TH").map(domText);
    expect(headers).toContain("Skipped");

    const rows = findDomNodes(host, (n) => n.tagName === "TR").slice(1);
    expect(rows).toHaveLength(3);
    const lastCell = (tr: FakeDomNode) => {
      const cells = findDomNodes(tr, (n) => n.tagName === "TD");
      return domText(cells[cells.length - 1]!);
    };
    expect(lastCell(rows[0]!)).toBe("3");
    expect(lastCell(rows[1]!)).toBe("0");
    expect(lastCell(rows[2]!)).toBe("\u2014");
    // U-10: the run time is the row header.
    expect(findDomNodes(rows[0]!, (n) => n.tagName === "TH" && n["scope"] === "row")).toHaveLength(1);

    // Selected row 0 shows non-zero breakdown in inspector.
    expect(domText(host)).toContain("Skipped layers");
    expect(domText(host)).toContain("warnings 1");
    expect(domText(host)).toContain("power 2");
    expect(domText(host)).toContain("commit 0123456-dirty");

    // Selecting row 1 (all zeros) hides skipped breakdown noise.
    const rowBtns = findDomNodes(host, (n) => n.tagName === "BUTTON" && classOf(n).includes("row-pick"));
    await act(() => {
      (rowBtns[1]!["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });
    expect(domText(host)).not.toContain("Skipped layers");
  });

  it("keeps the run that the user picked when a refresh puts a new run first", async () => {
    const run = (day: string): PipelineRun => ({
      run_time: `2026-10-${day}T10:00:00Z`,
      package_version: "0.2.0",
      storm_dates: ["2024-05-28"],
      file_count: 5,
    });
    const host = makeFakeElement("div");
    const show = (runs: PipelineRun[]) => act(() => render(h(Runs, { runs }), host as unknown as HTMLElement));
    const heading = () => domText(findDomNodes(host, (n) => n.tagName === "H2")[1]!);

    await show([run("26"), run("25")]);
    await show([run("27"), run("26"), run("25")]);
    expect(heading()).toBe("Run 2026-10-27T10:00:00Z");

    const rowBtns = findDomNodes(host, (n) => n.tagName === "BUTTON" && classOf(n).includes("row-pick"));
    await act(() => {
      (rowBtns[2]!["on_click"] as (e: { type: string }) => void)({ type: "click" });
    });
    await show([run("28"), run("27"), run("26"), run("25")]);
    expect(heading()).toBe("Run 2026-10-25T10:00:00Z");

    await show([run("28"), run("27")]);
    expect(heading()).toBe("Run 2026-10-28T10:00:00Z");
  });

  it("names each service present or missing in text, and gives the age state to the publish line only", async () => {
    mockPipelineState.status = "ready";
    mockPipelineState.data = {
      confidence: "radar-estimated hail size",
      run_time: "2026-10-26T00:00:00Z", // 36h before 2026-10-27T12:00:00Z -> aging
      package_version: "0.2.0",
      runs: [],
      archive: null,
      sources: [{ source: "iem", product: "sbw", storm_dates: ["2024-05-28"] }],
    };

    const host = makeFakeElement("div");
    await act(() => render(h(Pipeline, { view: "runs" }), host as unknown as HTMLElement));

    const dots = findDomNodes(host, (n) => classOf(n).includes("dot"));
    expect(dots.map((d) => d["data-state"])).toEqual(["aging", "missing", "missing", "missing", "ok", "missing", "missing"]);
    const lines = findDomNodes(host, (n) => n.tagName === "LI" && classOf(n) === "service").map(domText);
    expect(lines).toContain("IEM warningspresent");
    expect(lines).toContain("IODAmissing");
    expect(domText(host)).toContain("Last publish 1 d ago, aging");
  });
});
