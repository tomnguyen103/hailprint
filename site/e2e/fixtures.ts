import { readFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page, Route } from "@playwright/test";

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

// 1x1 transparent PNG for offline MapLibre sprite requests during E2E runs.
const EMPTY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

export async function handleE2eRoute(route: Route): Promise<void> {
  const url = new URL(route.request().url());
  if (url.hostname === "protomaps.github.io") {
    if (url.pathname.endsWith(".json")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    }
    if (url.pathname.endsWith(".png")) {
      return route.fulfill({ status: 200, contentType: "image/png", body: EMPTY_PNG });
    }
    return route.fulfill({ status: 200, contentType: "application/x-protobuf", body: Buffer.alloc(0) });
  }
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    return route.abort();
  }
  if (url.pathname === "/api/live") {
    return route.fulfill({ body: await readFile(join(FIXTURES, "api", "live.json")), contentType: "application/json" });
  }
  if (!url.pathname.startsWith("/data/")) {
    return route.continue();
  }
  const file = normalize(join(FIXTURES, url.pathname));
  if (!file.startsWith(FIXTURES + sep)) {
    return route.fulfill({ status: 404 });
  }
  try {
    return await route.fulfill({ body: await readFile(file), contentType: "application/json" });
  } catch {
    return route.fulfill({ status: 404 });
  }
}

export async function installFixtureRoute(page: Page): Promise<void> {
  await page.route("**/*", handleE2eRoute);
}
