import type { Storm } from "../data/types";
import { AREA_LABELS, METHOD_LABELS, PIPELINE_LABELS, TAB_LABELS, TOOL_LABELS, VIEW_LABELS, href, match, type Area } from "../router";
import { Link } from "./link";

interface Crumb {
  label: string;
  to?: string;
  mono?: boolean;
}

function crumbs(routePath: string, storms?: readonly Pick<Storm, "storm_date">[]): Crumb[] {
  const route = match(routePath);
  const area = (a: Area): Crumb => ({ label: AREA_LABELS[a], to: href({ area: a }) });
  switch (route.kind) {
    case "live":
      return [{ label: AREA_LABELS.live }];
    case "redirect-latest":
      return [{ label: AREA_LABELS.storms }];
    case "storms": {
      const known = storms === undefined || storms.some((s) => s.storm_date === route.date);
      return [
        area("storms"),
        {
          label: route.date,
          to: known
            ? href({ area: "storms", date: route.date, tab: "map", step: route.step ?? undefined })
            : undefined,
          mono: true,
        },
        { label: TAB_LABELS[route.tab] },
      ];
    }
    case "scorecard":
      return [area("scorecard"), { label: VIEW_LABELS[route.view] }];
    case "try":
      return [area("try"), { label: TOOL_LABELS[route.tool] }];
    case "method":
      return [area("method"), { label: METHOD_LABELS[route.page] }];
    case "pipeline":
      return [area("pipeline"), { label: PIPELINE_LABELS[route.view] }];
    default:
      return [];
  }
}

/** The browser tab title of a route path, the most specific name first. */
export function pageTitle(routePath: string): string {
  const labels = crumbs(routePath).map((c) => c.label).reverse();
  if (match(routePath).kind === "not-found") labels.push("Page not found");
  return [...labels, "Hailprint"].join(" \u00b7 ");
}

// shortcut: breadcrumb holds at most three items, upgrade when an area gains a deeper level
/** Area, storm date, and current page for a route path; nothing for a redirect or unknown route. */
export function Breadcrumb({
  routePath,
  storms,
}: {
  routePath: string;
  storms?: readonly Pick<Storm, "storm_date">[];
}) {
  const items = crumbs(routePath, storms);
  if (items.length === 0) return null;
  const last = items.length - 1;
  return (
    <nav class="breadcrumb" aria-label="Breadcrumb">
      <ol>
        {items.map((item, i) => (
          <li key={`${i}-${item.label}`} class={item.mono ? "crumb-mono" : undefined}>
            {i > 0 ? (
              <span class="crumb-sep" aria-hidden="true">
                /
              </span>
            ) : null}
            {i === last || item.to === undefined ? (
              <span
                aria-current={i === last ? "page" : undefined}
                class={item.mono ? "mono" : "crumb-label"}
              >
                {item.label}
              </span>
            ) : (
              <Link href={item.to} class={item.mono ? "mono" : undefined}>
                <span class="crumb-label">{item.label}</span>
              </Link>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
