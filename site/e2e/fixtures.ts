import { readFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page, Route } from "@playwright/test";

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

export async function handleE2eRoute(route: Route): Promise<void> {
  const url = new URL(route.request().url());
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
