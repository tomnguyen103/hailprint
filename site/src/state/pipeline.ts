import { DATA_BASE, fetchJson } from "../data/fetch";
import { guardPipeline } from "../data/guard";
import type { PipelineFile } from "../data/types";
import { REFRESH_MS, usePolledLoad } from "./index";

const PIPELINE_FILE = "pipeline.json";

/** The pipeline file (run log, archive coverage, sources), refreshed hourly and on tab focus. */
export function usePipeline() {
  return usePolledLoad<PipelineFile>(
    PIPELINE_FILE,
    (signal) => fetchJson(PIPELINE_FILE, guardPipeline, DATA_BASE, signal),
    REFRESH_MS,
    (d) => d.run_time,
  );
}
