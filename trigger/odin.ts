import { python } from "@trigger.dev/python";
import { schedules } from "@trigger.dev/sdk";

export const odinTask = schedules.task({
  id: "odin",
  cron: "0 * * * *",
  machine: "small-1x",
  retry: { maxAttempts: 3, minTimeoutInMs: 30_000 },
  maxDuration: 300,
  queue: {
    name: "odin",
    concurrencyLimit: 1,
  },
  run: async () => {
    const result = await python.runScript("./src/hailprint/__main__.py", ["cloud", "odin"], {
      env: { PYTHONPATH: "src" },
    });
    return { exitCode: result.exitCode };
  },
});
