import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ComponentChild, VNode } from "preact";
import { describe, expect, it } from "vitest";
import { guardLive, guardReports, guardSwath, guardWarnings } from "../data/guard";
import { FORBIDDEN_WORD } from "../test/prose";
import type { LiveData } from "../state/live";
import { formatAge } from "./freshness";
import { LiveViewContent, statusSentence } from "./live-view";

type Node = VNode<Record<string, unknown>>;

function findAll(node: ComponentChild, match: (vnode: Node) => boolean, out: Node[] = []): Node[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child as ComponentChild, match, out);
    return out;
  }
  if (node === null || typeof node !== "object") return out;
  const vnode = node as Node;
  if (match(vnode)) out.push(vnode);
  if (typeof vnode.type === "function" && vnode.type.name !== "LiveMap") {
    const rendered = (vnode.type as (props: Record<string, unknown>) => ComponentChild)(vnode.props);
    return findAll(rendered, match, out);
  }
  return findAll(vnode.props["children"] as ComponentChild, match, out);
}

function textOf(node: ComponentChild): string {
  if (Array.isArray(node)) return node.map((child) => textOf(child as ComponentChild)).join(" ");
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node !== "object") return String(node);
  const vnode = node as Node;
  if (typeof vnode.type === "function" && vnode.type.name !== "LiveMap") {
    return textOf((vnode.type as (props: Record<string, unknown>) => ComponentChild)(vnode.props));
  }
  return textOf(vnode.props["children"] as ComponentChild);
}

function loadFixture(kind: "hail" | "quiet"): LiveData {
  const doc = JSON.parse(
    readFileSync(fileURLToPath(new URL(`./fixtures/${kind}.json`, import.meta.url)), "utf8"),
  ) as Record<string, unknown>;
  return {
    now: guardLive(doc["now"]),
    swath: guardSwath(doc["swath"]),
    reports: guardReports(doc["reports"]),
    warnings: guardWarnings(doc["warnings"]),
    notes: [],
  };
}

describe("formatAge", () => {
  it.each([
    [59, "59 min ago"],
    [60, "1 h ago"],
    [1439, "23 h ago"],
    [1440, "1 d ago"],
    [30187, "20 d ago"],
  ])("renders %i minutes as %s (US-06.2)", (minutes, text) => {
    expect(formatAge(minutes)).toBe(text);
  });

  it("keeps tabular numerals on the age badge after the font shorthand", () => {
    // Regression: the `font` shorthand resets font-variant-numeric, so the declaration must come after it.
    const liveCss = readFileSync(fileURLToPath(new URL("../styles/live.css", import.meta.url)), "utf8");
    const body = /\.live-freshness\s*\{([^}]*)\}/.exec(liveCss)?.[1] ?? "";
    const fontAt = body.search(/(^|\s)font:/);
    const numericAt = body.indexOf("font-variant-numeric: tabular-nums");
    expect(fontAt).toBeGreaterThanOrEqual(0);
    expect(numericAt).toBeGreaterThan(fontAt);
  });
});

describe("LiveViewContent", () => {
  it("renders title, fresh chip, hail status sentence, five stats, map props, and five source rows (US-03.1)", () => {
    const data = loadFixture("hail");
    const tree = LiveViewContent({
      data,
      now: new Date("2024-05-29T12:20:00Z"),
    });
    const text = textOf(tree);

    expect(findAll(tree, (v) => v.type === "h1").map(textOf)).toEqual(["Live \u00b7 Harris County"]);
    const chip = findAll(tree, (v) => v.props["data-freshness"] !== undefined)[0]!;
    expect(chip.props["data-freshness"]).toBe("fresh");
    expect(textOf(chip)).toContain("fresh");
    expect(textOf(chip)).toContain("6 min ago");

    expect(statusSentence(data.now)).toBe(
      "Radar-estimated hail size at or above 2.00 in (hen egg) fell over Harris County in the last 24 h.",
    );
    expect(text).toContain(
      "Radar-estimated hail size at or above 2.00 in (hen egg) fell over Harris County in the last 24 h.",
    );

    expect(text).toContain("2.08 in");
    expect(text).toContain("10");
    expect(text).toContain("0 / 5");
    expect(text).toContain("735");
    expect(text).toContain("CenterPoint customers only");
    expect(text).toContain("Harris");
    expect(text).toContain("714 (<0.1%)");
    expect(text).toContain("Brazoria");
    expect(text).toContain("13 (<0.1%)");

    const mapNode = findAll(tree, (v) => typeof v.type === "function" && v.type.name === "LiveMap")[0]!;
    expect(mapNode.props).toEqual({
      swath: data.swath,
      reports: data.reports,
      warnings: data.warnings,
    });

    const sourceRows = findAll(tree, (v) => v.type === "tr");
    expect(sourceRows).toHaveLength(6); // 1 header + 5 sources
    expect(text).toContain("MESH_Max_1440min_00.50");
    expect(text).toContain("MESH_Max_60min_00.50");
    expect(text).toContain("preliminary hail reports");
    expect(text).toContain("odin-real-time-outages-county");
  });

  it("renders the quiet sentence, newest storm link, and em-dash unavailable stats when quiet and optional fields are null (US-01.1, US-01.5)", () => {
    const base = loadFixture("quiet");
    const data: LiveData = {
      ...base,
      now: { ...base.now, last_hour: null, power: null },
    };
    const tree = LiveViewContent({
      data,
      newest: "2026-08-28",
      now: new Date("2026-11-03T14:15:00Z"),
    });
    const text = textOf(tree);

    expect(statusSentence(data.now)).toBe(
      "No radar-estimated hail size at or above 0.75 in over Harris County in the last 24 h.",
    );
    expect(text).toContain("No radar-estimated hail size at or above 0.75 in over Harris County in the last 24 h.");

    const stormLinks = findAll(tree, (v) => v.type === "a" && v.props["href"] === "/storms/2026-08-28/map");
    expect(stormLinks).toHaveLength(1);
    expect(textOf(stormLinks[0])).toContain("2026-08-28");

    const stats = findAll(tree, (v) => v.props["class"] === "live-stat");
    expect(stats).toHaveLength(5);
    expect(textOf(stats[1])).toContain("\u2014");
    expect(textOf(stats[1])).toContain("unavailable");
    expect(textOf(stats[4])).toContain("\u2014");
    expect(textOf(stats[4])).toContain("unavailable");

    const withoutNewest = LiveViewContent({
      data,
      newest: null,
      now: new Date("2026-11-03T14:15:00Z"),
    });
    expect(findAll(withoutNewest, (v) => v.type === "a" && typeof v.props["href"] === "string")).toHaveLength(0);
  });

  it.each([
    ["spc-daily", 2],
    ["iem", 3],
  ])("shows a failed %s source as unavailable, never as zero (US-01.5)", (source, index) => {
    const base = loadFixture("hail");
    const now = {
      ...base.now,
      reports: { count: 0, max_size_in: null },
      warnings: { ...base.now.warnings, active: 0, count: 0 },
      sources: base.now.sources.map((s) => (s.source === source ? { ...s, ok: false, message: "HTTP 503" } : s)),
    };
    const tree = LiveViewContent({ data: { ...base, now }, now: new Date(base.now.run_time) });
    const stats = findAll(tree, (v) => v.props["class"] === "live-stat").map(textOf);

    expect(stats[index]).toContain("\u2014");
    expect(stats[index]).toContain("unavailable");
    expect(stats[index]).not.toContain("0");
    expect(stats[5 - index]).toContain("0");
  });

  it.each([
    [1, 0, "1 (<0.1%)"],
    [0, 0, "0 (0%)"],
    [714, 0.0004, "714 (<0.1%)"],
  ])("reads %i customers out at share %d as %s (US-03.1, US-03.2)", (customers_out, share_out, text) => {
    const base = loadFixture("hail");
    const county = { ...base.now.power!.counties[0]!, customers_out, share_out };
    const now = { ...base.now, power: { ...base.now.power!, counties: [county] } };
    const tree = LiveViewContent({ data: { ...base, now }, now: new Date(base.now.run_time) });

    expect(findAll(tree, (v) => v.type === "dd").map(textOf)).toEqual([text]);
  });

  it("offers no newest storm date link when the SPC source failed (US-03.3)", () => {
    const base = loadFixture("quiet");
    const now = {
      ...base.now,
      sources: base.now.sources.map((s) => (s.source === "spc-daily" ? { ...s, ok: false } : s)),
    };
    const tree = LiveViewContent({ data: { ...base, now }, newest: "2026-08-28", now: new Date(base.now.run_time) });

    expect(findAll(tree, (v) => v.type === "a" && typeof v.props["href"] === "string")).toHaveLength(0);
    expect(textOf(findAll(tree, (v) => v.props["class"] === "live-stat")[2])).toContain("unavailable");
  });

  it("prints no size for a raster that holds no value", () => {
    const data = loadFixture("quiet");
    const now = {
      ...data.now,
      mesh: { ...data.now.mesh, max_mesh_mm: null, class_count: 0 },
      last_hour: { key: "k", valid_time: data.now.run_time, max_mesh_mm: null },
    };
    const text = textOf(LiveViewContent({ data: { ...data, now }, now: new Date(data.now.run_time) }));
    expect(text).not.toContain("0.00 in");
    expect(text.match(/no radar value in the raster/g)).toHaveLength(2);
  });

  it("shows layer notes and source failure messages without hiding the page (US-03.3)", () => {
    const base = loadFixture("quiet");
    const data: LiveData = {
      ...base,
      warnings: null,
      notes: ["warnings: receipt is not an object"],
      now: {
        ...base.now,
        sources: base.now.sources.map((s, i) => (i === 4 ? { ...s, ok: false, message: "HTTP 503" } : s)),
      },
    };
    const tree = LiveViewContent({
      data,
      now: new Date("2026-11-03T14:15:00Z"),
    });
    const text = textOf(tree);

    expect(text).toContain("warnings: receipt is not an object");
    expect(text).toContain("HTTP 503");
  });

  it("marks the freshness chip aging at 20-59 min and stale at 60 min or more while keeping data visible (US-03.5)", () => {
    const data = loadFixture("quiet");
    const agingTree = LiveViewContent({
      data,
      now: new Date("2026-11-03T14:44:57Z"),
    });
    const agingChip = findAll(agingTree, (v) => v.props["data-freshness"] !== undefined)[0]!;
    expect(agingChip.props["data-freshness"]).toBe("aging");
    expect(textOf(agingChip)).toContain("aging");
    expect(textOf(agingChip)).toContain("35 min ago");

    const staleTree = LiveViewContent({
      data,
      now: new Date("2026-11-03T15:39:57Z"),
    });
    const staleChip = findAll(staleTree, (v) => v.props["data-freshness"] !== undefined)[0]!;
    expect(staleChip.props["data-freshness"]).toBe("stale");
    expect(textOf(staleChip)).toContain("stale");
    expect(textOf(staleChip)).toContain("1 h ago");
    expect(textOf(staleTree)).toContain("1,572");
  });

  it("never uses the forbidden word or causal outage phrases", () => {
    const banned = [
      FORBIDDEN_WORD,
      ...[["internet", "down"], ["caused", "by", "hail"], ["because", "of", "hail"]].map((w) => w.join(" ")),
    ];
    for (const kind of ["hail", "quiet"] as const) {
      const text = textOf(
        LiveViewContent({
          data: loadFixture(kind),
          now: new Date("2026-11-03T14:15:00Z"),
        }),
      ).toLowerCase();
      for (const phrase of banned) {
        expect(text).not.toContain(phrase);
      }
    }
  });

  it("omits archive case study controls and links newest storm only when quiet (US-01.1, US-01.5)", () => {
    const quietTree = LiveViewContent({
      data: loadFixture("quiet"),
      newest: "2026-08-28",
      now: new Date("2026-11-03T14:15:00Z"),
    });
    expect(findAll(quietTree, (v) => v.props["class"] === "quiet-sky-banner")).toHaveLength(0);
    expect(findAll(quietTree, (v) => String(v.props["class"] ?? "").includes("case-study-pill"))).toHaveLength(0);
    const quietLinks = findAll(quietTree, (v) => v.type === "a" && typeof v.props["href"] === "string");
    expect(quietLinks).toHaveLength(1);
    expect(quietLinks[0]!.props["href"]).toBe("/storms/2026-08-28/map");

    const hailTree = LiveViewContent({
      data: loadFixture("hail"),
      newest: "2026-08-28",
      now: new Date("2026-11-03T14:15:00Z"),
    });
    expect(findAll(hailTree, (v) => v.props["class"] === "quiet-sky-banner")).toHaveLength(0);
    expect(findAll(hailTree, (v) => String(v.props["class"] ?? "").includes("case-study-pill"))).toHaveLength(0);
    expect(findAll(hailTree, (v) => v.type === "a" && typeof v.props["href"] === "string")).toHaveLength(0);
  });
});

