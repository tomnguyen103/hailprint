import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { additionalFiles } from "@trigger.dev/build/extensions/core";
import type { BuildExtension } from "@trigger.dev/core/v3/build";
import { pythonExtension } from "@trigger.dev/python/extension";
import { defineConfig } from "@trigger.dev/sdk";

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();

const DEPLOYED = ["src", "trigger", "trigger.config.ts", "package.json", "package-lock.json", "pyproject.toml", "requirements.txt"];

// the published run entries name the deployed commit: a merge to main does not deploy these tasks
const commitFile: BuildExtension = {
  name: "commitFile",
  onBuildComplete(context, manifest) {
    if (context.target === "dev") return;
    const dirty = git("status", "--porcelain", "--", ...DEPLOYED) ? "-dirty" : "";
    const dir = join(manifest.outputPath, "src", "hailprint");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "COMMIT"), `${git("rev-parse", "--short=12", "HEAD")}${dirty}`);
  },
};

const copyPythonPackageLayer: BuildExtension = {
  name: "copyPythonPackageLayer",
  onBuildComplete(context) {
    if (context.target === "dev") return;
    context.addLayer({
      id: "python-package-sources",
      image: {
        instructions: [
          "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libeccodes0 libeccodes-data && rm -rf /var/lib/apt/lists/*",
          "COPY --from=ghcr.io/astral-sh/uv:0.7.2 /uv /usr/local/bin/uv",
          "RUN uv python install 3.12 --install-dir /opt/python && cp -a /opt/python/cpython-*/* /usr/local/ && rm -f /usr/local/lib/python3.12/EXTERNALLY-MANAGED && ln -sf /usr/local/bin/python3.12 /usr/local/bin/python3",
          "COPY pyproject.toml .",
          "COPY src ./src",
        ],
      },
    });
  },
};

export default defineConfig({
  project: "proj_mjwgiidkcgxnkmfqptiq",
  dirs: ["./trigger"],
  maxDuration: 3600,
  build: {
    extensions: [
      additionalFiles({
        files: ["./pyproject.toml", "./src/**"],
      }),
      commitFile,
      copyPythonPackageLayer,
      pythonExtension({
        requirementsFile: "./requirements.txt",
        scripts: [
          "./src/**/*.py",
          "./src/**/*.json",
          "./src/**/*.geojson",
        ],
      }),
    ],
  },
});
