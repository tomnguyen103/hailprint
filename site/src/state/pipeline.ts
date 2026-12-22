import { fetchJson } from "../data/fetch";
import { guardPipeline } from "../data/guard";
import type { PipelineFile } from "../data/types";
import { REFRESH_MS, usePolledLoad } from "./index";

const PIPELINE_FILE = "pipeline.json";

/** The pipeline file (run log, archive coverage, sources), refreshed hourly and on tab focus. */
export function usePipeline() {
  return usePolledLoad<PipelineFile>(
    PIPELINE_FILE,
    () => fetchJson(PIPELINE_FILE, guardPipeline),
    REFRESH_MS,
    (d) => d.run_time,
  );
}
