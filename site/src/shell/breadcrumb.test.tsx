import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { VNode } from "preact";
import { describe, expect, it } from "vitest";
import type { Storm } from "../data/types";
import { Breadcrumb, pageTitle } from "./breadcrumb";

interface Item {
  key: unknown;
  liClass: string | undefined;
  text: string;
  href: string | undefined;
  current: boolean;
  mono: boolean;
  hasSep: boolean;
}

function text(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return text((node as VNode<{ children?: unknown }>).props?.children);
}

function childrenOf(node: unknown): VNode<{ href?: string; class?: string; "aria-current"?: string; "aria-hidden"?: string; children?: unknown }>[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (Array.isArray(node)) return node.flatMap(childrenOf);
  return [node as VNode<{ href?: string; class?: string; "aria-current"?: string; "aria-hidden"?: string; children?: unknown }>];
}

function items(path: string, storms?: readonly Pick<Storm, "storm_date">[]): Item[] | null {
  const nav = Breadcrumb({ routePath: path, storms: storms as readonly Storm[] | undefined }) as VNode<{
    children?: unknown;
    "aria-label"?: string;
  }> | null;
  if (nav === null) return null;
  expect(nav.type).toBe("nav");
  expect(nav.props["aria-label"]).toBe("Breadcrumb");
  const ol = nav.props.children as VNode<{ children?: unknown }>;
  expect(ol.type).toBe("ol");
  const lis = ([] as VNode<{ class?: string; children?: unknown }>[]).concat(ol.props.children as never);
  return lis.map((li) => {
    const parts = childrenOf(li.props.children);
    const sep = parts.find((p) => p.props?.class === "crumb-sep");
    const inner = parts.find((p) => p.props?.class !== "crumb-sep")!;
    if (sep) {
      expect(sep.type).toBe("span");
      expect(sep.props["aria-hidden"]).toBe("true");
      expect(text(sep)).toBe("/");
    }
    return {
      key: li.key,
      liClass: li.props.class,
      text: text(inner),
      href: inner.props.href,
      current: inner.props["aria-current"] === "page",
      mono: (inner.props.class ?? "").includes("mono"),
      hasSep: sep !== undefined,
    };
  });
}

describe("Breadcrumb (US-01.1, US-01.2, US-01.3)", () => {
  it("shows area, storm date, and page on a storm route with explicit separators and indexed keys", () => {
    const got = items("/storms/2024-05-28/score")!;
    expect(got.map((i) => i.text)).toEqual(["Storms", "2024-05-28", "Score"]);
    expect(got.map((i) => i.key)).toEqual(["0-Storms", "1-2024-05-28", "2-Score"]);
    expect(got.map((i) => i.hasSep)).toEqual([false, true, true]);
    expect(got[0]).toMatchObject({ href: "/storms", current: false });
    expect(got[1]).toMatchObject({ href: "/storms/2024-05-28/map", current: false, mono: true, liClass: "crumb-mono" });
    expect(got[2]).toMatchObject({ href: undefined, current: true });
  });

  it("wraps each link text in a crumb-label span", () => {
    const nav = Breadcrumb({ routePath: "/storms/2024-05-28/score" }) as VNode<{ children?: unknown }>;
    const ol = nav.props.children as VNode<{ children?: unknown }>;
    const lis = ([] as VNode<{ children?: unknown }>[]).concat(ol.props.children as never);
    const link = childrenOf(lis[0]!.props.children).find((p) => p.props?.href !== undefined)!;
    const label = link.props.children as VNode<{ class?: string }>;
    expect(label.type).toBe("span");
    expect(label.props.class).toBe("crumb-label");
  });

  it("preserves step on date crumb when on /storms/<date>/map/<step>", () => {
    const got = items("/storms/2024-05-28/map/39", [{ storm_date: "2024-05-28" }])!;
    expect(got.map((i) => i.text)).toEqual(["Storms", "2024-05-28", "Map"]);
    expect(got[1]).toMatchObject({ href: "/storms/2024-05-28/map/39", current: false, mono: true });
    expect(got[2]).toMatchObject({ href: undefined, current: true });
  });

  it("renders unknown storm date as plain text without aria-current when storms prop is provided", () => {
    const got = items("/storms/2099-01-01/map", [{ storm_date: "2024-05-28" }])!;
    expect(got.map((i) => i.text)).toEqual(["Storms", "2099-01-01", "Map"]);
    expect(got[0]).toMatchObject({ href: "/storms", current: false });
    expect(got[1]).toMatchObject({ href: undefined, current: false, mono: true, liClass: "crumb-mono" });
    expect(got[2]).toMatchObject({ href: undefined, current: true });
  });

  it("emits Storms current item on /storms (redirect-latest)", () => {
    const got = items("/storms")!;
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ text: "Storms", href: undefined, current: true, hasSep: false });
  });

  it("shows one current item on /live", () => {
    const got = items("/live")!;
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ text: "Live", href: undefined, current: true });
  });

  it("shows area and view on a scorecard route", () => {
    expect(items("/scorecard/curve")!.map((i) => i.text)).toEqual(["Scorecard", "Curve"]);
  });

  it("shows area and tool on a try route", () => {
    expect(items("/try/point")!.map((i) => i.text)).toEqual(["Try it", "Point"]);
  });

  it("shows area and page on a method route", () => {
    const got = items("/method/storm-date")!;
    expect(got.map((i) => i.text)).toEqual(["Method", "Storm date"]);
    expect(got[0]!.href).toBe("/method");
  });

  it("shows area and view on a pipeline route", () => {
    expect(items("/pipeline/archive")!.map((i) => i.text)).toEqual(["Pipeline", "Archive"]);
  });

  it("renders nothing for an unknown or / redirect route", () => {
    expect(items("/nope")).toBeNull();
    expect(items("/")).toBeNull();
  });

  it("titles the browser tab with the most specific name first", () => {
    expect(pageTitle("/storms/2024-05-28/score")).toBe("Score \u00b7 2024-05-28 \u00b7 Storms \u00b7 Hailprint");
    expect(pageTitle("/nope")).toBe("Page not found \u00b7 Hailprint");
    expect(pageTitle("/")).toBe("Hailprint");
  });

  it("keeps mono storm-date crumb unshrunk in shell.css and uses explicit .crumb-sep instead of CSS content", () => {
    const css = readFileSync(fileURLToPath(new URL("../styles/shell.css", import.meta.url)), "utf8");
    expect(css).not.toContain('content: "/"');
    expect(css).toMatch(/\.breadcrumb\s+li\.crumb-mono\s*\{[^}]*flex-shrink:\s*0/);
  });
});
