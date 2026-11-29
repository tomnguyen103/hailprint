import { useState } from "preact/hooks";
import "../styles/storms.css";
import "../styles/pipeline.css";
import type { PipelineFile } from "../data/types";
import { PIPELINE_LABELS, PIPELINE_VIEWS, href, type PipelineView } from "../router";
import { ScopeDrawer } from "../shell/scope-drawer";
import { ErrorState, LoadingState } from "../shell/states";
import { SubTabs } from "../shell/sub-tabs";
import { usePipeline } from "../state/pipeline";
import { ageOf } from "./age";
import { Archive } from "./archive";
import { Runs } from "./runs";
import { Sources } from "./sources";

const FILE = "pipeline.json";
const FRESH_MAX_MS = 26 * 3_600_000;
const AGING_MAX_MS = 50 * 3_600_000;

export type ServiceState = "fresh" | "aging" | "stale" | "missing";

function publishFreshness(runTime: string, now: Date): Exclude<ServiceState, "missing"> {
  const then = new Date(runTime).getTime();
  if (Number.isNaN(then)) return "stale";
  const ageMs = Math.max(0, now.getTime() - then);
  if (ageMs <= FRESH_MAX_MS) return "fresh";
  if (ageMs <= AGING_MAX_MS) return "aging";
  return "stale";
}

/** Return each pipeline service with its publish-freshness or missing state. */
export function services(file: PipelineFile, now: Date = new Date()): { name: string; state: ServiceState }[] {
  const has = (key: "source" | "product", word: string) =>
    file.sources.some((s) => s[key].toLowerCase().split(/[^a-z0-9]+/).includes(word));
  const freshness = publishFreshness(file.run_time, now);
  const status = (present: boolean): ServiceState => (present ? freshness : "missing");
  return [
    { name: "MESH archive", state: status(file.archive !== null || has("source", "mrms")) },
    { name: "SPC reports", state: status(has("product", "hail") || has("source", "spc")) },
    { name: "HCAD parcels", state: status(has("source", "hcad")) },
    { name: "IEM warnings", state: status(has("source", "iem")) },
    { name: "EAGLE-I/ODIN", state: status(has("source", "eaglei") || has("source", "odin")) },
    { name: "IODA", state: status(has("source", "ioda")) },
  ];
}

/** The Pipeline area: services in the scope sidebar, one view of the pipeline file in the main column. */
export function Pipeline({ view }: { view: PipelineView }) {
  const file = usePipeline();
  const [servicesOpen, setServicesOpen] = useState(false);
  const close = () => setServicesOpen(false);

  if (file.status === "error") return <ErrorState error={file.error} onRetry={file.retry} />;
  if (file.status === "loading") return file.showLoading ? <LoadingState file={FILE} /> : null;
  const data = file.data;
  const age = ageOf(data.run_time, new Date());

  let body;
  if (view === "runs") body = <Runs runs={data.runs} />;
  else if (view === "archive") body = <Archive archive={data.archive} />;
  else body = <Sources sources={data.sources} />;

  return (
    <div class="workspace pipeline">
      <div class="scope-rail">
        <button
          type="button"
          class="button button-small"

          aria-expanded={servicesOpen}
          aria-controls="pipeline-scope"
          onClick={() => setServicesOpen(true)}
        >
          Services
        </button>
      </div>
      <ScopeDrawer id="pipeline-scope" label="Services" title="Services" open={servicesOpen} onClose={close} as="aside">
        <p class="service-publish pane-note">
          Last publish <span class="mono">{age}</span>
        </p>
        <ul class="service-list">
          {services(data).map((s) => (
            <li key={s.name} class="service">
              <span class="dot" data-state={s.state} role="img" aria-label={s.state} />
              <span>{s.name}</span>
            </li>
          ))}
        </ul>
      </ScopeDrawer>
      <div class="workspace-main">
        <h1 class="visually-hidden">Pipeline</h1>
        <SubTabs
          label="Pipeline views"
          tabs={PIPELINE_VIEWS.map((v) => ({ id: v, label: PIPELINE_LABELS[v], href: href({ area: "pipeline", view: v }) }))}
          selected={view}
        />
        <section class="pane" data-primary-region>
          <h2 class="visually-hidden">{PIPELINE_LABELS[view]}</h2>
          {body}
        </section>
      </div>
    </div>
  );
}
