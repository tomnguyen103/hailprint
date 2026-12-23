// History-API router. Pure: no Preact import, window touched only inside navigate/replace.
// Routes carry zero query strings; href() is the one place that builds a path.

import { isValidCalendarDate } from "./data/constants";
import { isStep, parseStep } from "./time/step";

export const AREAS = ["live", "storms", "scorecard", "try", "method", "pipeline"] as const;
export type Area = (typeof AREAS)[number];

export const TABS = ["map", "parcels", "score", "data"] as const;
export type Tab = (typeof TABS)[number];

export const SCORECARD_VIEWS = ["table", "grid", "curve"] as const;
export type ScorecardView = (typeof SCORECARD_VIEWS)[number];

export const TRY_TOOLS = ["tune", "point", "compare", "run"] as const;
export type TryTool = (typeof TRY_TOOLS)[number];

export const METHOD_PAGES = ["data", "storm-date", "size-classes", "scoring", "limits", "impacts"] as const;
export type MethodPage = (typeof METHOD_PAGES)[number];

export const PIPELINE_VIEWS = ["runs", "archive", "sources"] as const;
export type PipelineView = (typeof PIPELINE_VIEWS)[number];

export const AREA_LABELS: Record<Area, string> = { live: "Live", storms: "Storms", scorecard: "Scorecard", try: "Try it", method: "Method", pipeline: "Pipeline" };
export const TAB_LABELS: Record<Tab, string> = { map: "Map", parcels: "Parcels", score: "Score", data: "Data" };
export const METHOD_LABELS: Record<MethodPage, string> = {
  data: "Data", "storm-date": "Storm date", "size-classes": "Size classes", scoring: "Scoring", limits: "Limits", impacts: "Impacts",
};
export const VIEW_LABELS: Record<ScorecardView, string> = { table: "Table", grid: "Grid", curve: "Curve" };
export const TOOL_LABELS: Record<TryTool, string> = { tune: "Tune", point: "Point", compare: "Compare", run: "Run" };
export const PIPELINE_LABELS: Record<PipelineView, string> = { runs: "Runs", archive: "Archive", sources: "Sources" };

export type Route =
  // `/` lands on the live view; bare `/storms` still lands on the newest storm date.
  | { kind: "redirect-live" }
  | { kind: "redirect-latest" }
  | { kind: "live" }
  // step is the map step of /map/<step>; null means the default step (see time/step.ts).
  | { kind: "storms"; date: string; tab: Tab; step: number | null }
  | { kind: "scorecard"; view: ScorecardView }
  | { kind: "try"; tool: TryTool }
  | { kind: "method"; page: MethodPage }
  | { kind: "pipeline"; view: PipelineView }
  | { kind: "not-found" };

export type Target =
  | { area: "live" }
  | { area: "storms"; date?: string; tab?: Tab; step?: number }
  | { area: "scorecard"; view?: ScorecardView }
  | { area: "try"; tool?: TryTool }
  | { area: "method"; page?: MethodPage }
  | { area: "pipeline"; view?: PipelineView };

function isArea(value: string): value is Area { return (AREAS as readonly string[]).includes(value); }
function isTab(value: string): value is Tab { return (TABS as readonly string[]).includes(value); }

/** The second path part of an area with sub-pages: the first option when absent, null when unknown. */
function subOf<T extends string>(options: readonly T[], parts: string[]): T | null {
  const [, sub] = parts;
  if (parts.length === 1) return options[0]!;
  if (parts.length === 2 && sub !== undefined && (options as readonly string[]).includes(sub)) return sub as T;
  return null;
}

export function match(path: string): Route {
  const parts = path.split("/").filter((p) => p !== "");
  const [head, date, tab, ...rest] = parts;
  if (head === undefined) return { kind: "redirect-live" };
  if (!isArea(head)) return { kind: "not-found" };
  if (head === "live") return parts.length === 1 ? { kind: "live" } : { kind: "not-found" };
  if (head === "scorecard") {
    const view = subOf(SCORECARD_VIEWS, parts);
    return view === null ? { kind: "not-found" } : { kind: "scorecard", view };
  }
  if (head === "try") {
    const tool = subOf(TRY_TOOLS, parts);
    return tool === null ? { kind: "not-found" } : { kind: "try", tool };
  }
  if (head === "method") {
    const page = subOf(METHOD_PAGES, parts);
    return page === null ? { kind: "not-found" } : { kind: "method", page };
  }
  if (head === "pipeline") {
    const view = subOf(PIPELINE_VIEWS, parts);
    return view === null ? { kind: "not-found" } : { kind: "pipeline", view };
  }
  if (date === undefined) return { kind: "redirect-latest" };
  const [stepPart, ...more] = rest;
  if (!isValidCalendarDate(date) || more.length > 0) return { kind: "not-found" };
  if (tab !== undefined && !isTab(tab)) return { kind: "not-found" };
  if (stepPart !== undefined && tab !== "map") return { kind: "not-found" };
  return {
    kind: "storms",
    date,
    tab: tab ?? "map",
    step: stepPart === undefined ? null : parseStep(stepPart),
  };
}

export function href(target: Target): string {
  if (target.area === "live") return "/live";
  if (target.area === "storms") {
    if (target.date === undefined) return "/storms";
    const tab = target.tab ?? "map";
    const step = tab === "map" && target.step !== undefined && isStep(target.step) ? `/${target.step}` : "";
    return `/storms/${target.date}/${tab}${step}`;
  }
  if (target.area === "scorecard") return target.view === undefined ? "/scorecard" : `/scorecard/${target.view}`;
  if (target.area === "try") return target.tool === undefined ? "/try" : `/try/${target.tool}`;
  if (target.area === "method") return target.page === undefined ? "/method" : `/method/${target.page}`;
  return target.view === undefined ? "/pipeline" : `/pipeline/${target.view}`;
}

/** The area and its page or storm date; a tab or a step inside one storm date keeps the same page. */
function pageOf(path: string): string {
  return path.split("/").slice(0, 3).join("/");
}

/** Push a path, tell every route listener, and start a new page at its top. */
export function navigate(path: string): void {
  const from = window.location.pathname;
  if (from === path) return;
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
  // instant: base.css sets a smooth scroll, and the page swap stops a smooth scroll part-way
  if (pageOf(from) !== pageOf(path)) window.scrollTo?.({ top: 0, left: 0, behavior: "instant" });
}

/** Navigate to a typed Target route or path string. */
export function go(target: Target | string): void {
  navigate(typeof target === "string" ? target : href(target));
}

/** Replace the current path (redirects), so Back skips it. */
export function replace(path: string): void {
  window.history.replaceState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}


