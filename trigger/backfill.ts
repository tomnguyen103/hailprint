import { python } from "@trigger.dev/python";
import { task } from "@trigger.dev/sdk";
import { PARTIAL_EXIT, isPartialExit } from "./common";

export const backfillTask = task({
  id: "backfill",
  machine: "medium-1x",
  retry: { maxAttempts: 1 },
  maxDuration: 3600,
  queue: {
    name: "pipeline",
    concurrencyLimit: 1,
  },
  run: async () => {
    try {
      const result = await python.runScript("./src/hailprint/__main__.py", ["cloud", "backfill"], {
        env: { PYTHONPATH: "src" },
      });
      return { exitCode: result.exitCode, partial: false };
    } catch (err) {
      if (isPartialExit(err)) {
        console.warn(JSON.stringify({ task: "backfill", exitCode: PARTIAL_EXIT, partial: true }));
        return { exitCode: PARTIAL_EXIT, partial: true };
      }
      throw err;
    }
  },
});
