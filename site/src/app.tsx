import { useEffect } from "preact/hooks";
import type { Storm } from "./data/types";
import { LiveView } from "./live/live-view";
import { Method } from "./method/method";
import { ageOf } from "./pipeline/age";
import { Pipeline } from "./pipeline/pipeline";
import { href, replace, type Area } from "./router";
import { Scorecard } from "./scorecard/scorecard";
import { AreaBoundary } from "./shell/area-boundary";
import { IndexStatus } from "./shell/global-search";
import { pageTitle } from "./shell/breadcrumb";
import { Layout } from "./shell/layout";
import { EmptyState, ErrorState, LoadingState, PageHeader } from "./shell/states";
import { useIndex } from "./state/index";
import { useRoute } from "./state/route";
import { landingStorm } from "./storms/select";
import { Workspace } from "./storms/workspace";
import { TryIt } from "./try/try";

const NO_INDEX = "No storm dates in catalog.";
/** One missed nightly run plus a margin of 12 hours. */
const STALE_INDEX_MS = 36 * 3_600_000;
const EMPTY_STORMS: readonly Storm[] = [];

export function App() {
  const { path, route } = useRoute();
  const index = useIndex();
  const storms = index.status === "ready" ? index.data.storms : EMPTY_STORMS;
  const newest = storms[0];
  const landing = landingStorm(storms);
  useEffect(() => {
    if (route.kind === "redirect-live") {
      replace(href({ area: "live" }));
    } else if (route.kind === "redirect-latest" && landing) {
      replace(href({ area: "storms", date: landing.storm_date, tab: "map" }));
    }
  }, [route.kind, landing]);
  // A step that does not exist parses as no step, so the address drops it to match the default that shows.
  const badStep = route.kind === "storms" && route.step === null && path.split("/").filter(Boolean).length > 3;
  useEffect(() => {
    if (badStep && route.kind === "storms") replace(href({ area: "storms", date: route.date, tab: "map" }));
  }, [path]);
  useEffect(() => {
    document.title = pageTitle(path);
  }, [path]);
  const active: Area | null =
    route.kind === "redirect-live" || route.kind === "live"
      ? "live"
      : route.kind === "scorecard" || route.kind === "try" || route.kind === "method" || route.kind === "pipeline"
        ? route.kind
        : route.kind === "not-found" ? null : "storms";
  let body;
  if (route.kind === "not-found") {
    body = (
      <>
        <PageHeader title="Page not found" />
        <EmptyState sentence="No page at this address." link={{ href: href({ area: "live" }), label: "Live" }} />
      </>
    );
  } else if (route.kind === "redirect-live") {
    body = null;
  } else if (route.kind === "live") {
    body = <LiveView newest={newest?.storm_date ?? null} />;
  } else if (route.kind === "method") {
    body = <Method page={route.page} />;
  } else if (route.kind === "pipeline") {
    body = <Pipeline view={route.view} />;
  } else if (index.status === "error") {
    body = <><h1 class="visually-hidden">{pageTitle(path)}</h1><ErrorState error={index.error} onRetry={index.retry} /></>;
  } else if (index.status === "loading") {
    body = index.showLoading ? <><h1 class="visually-hidden">{pageTitle(path)}</h1><LoadingState file="storms.json" /></> : null;
  } else if (!newest) {
    body = <EmptyState sentence={NO_INDEX} />;
  } else if (route.kind === "redirect-latest") {
    body = null;
  } else if (route.kind === "scorecard") {
    body = <Scorecard index={index.data} view={route.view} />;
  } else if (route.kind === "try") {
    body = <TryIt index={index.data} tool={route.tool} />;
  } else {
    const storm = storms.find((s) => s.storm_date === route.date);
    body = storm ? <Workspace index={index.data} storm={storm} tab={route.tab} />
      : <EmptyState sentence={`No storm date ${route.date} in catalog.`} link={{ href: href({ area: "storms", date: newest.storm_date }), label: newest.storm_date }} />;
  }
  const usesIndex = active === "storms" || active === "scorecard" || active === "try";
  const stale =
    usesIndex && index.status === "ready" && index.now.getTime() - Date.parse(index.data.run_time) > STALE_INDEX_MS;
  return (
    <IndexStatus.Provider value={index.status}>
      <Layout active={active} routePath={path} storms={index.status === "ready" ? index.data.storms : undefined}>
        <AreaBoundary resetKey={path}>
          {stale ? (
            <p class="stale-note" role="status">
              Storm data was last published {ageOf(index.data.run_time, index.now)}. Newer storm dates can be missing.
            </p>
          ) : null}
          {body}
        </AreaBoundary>
      </Layout>
    </IndexStatus.Provider>
  );
}
