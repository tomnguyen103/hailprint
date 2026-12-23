import { type PlaywrightTestConfig, defineConfig, devices } from "@playwright/test";

const ORIGIN = "http://localhost:4174";

export const baseConfig: PlaywrightTestConfig = {
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  forbidOnly: true,
  retries: 0,
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
};

export default defineConfig({
  ...baseConfig,
  use: { baseURL: ORIGIN },
  webServer: {
    command: "npm run dev -- --port 4174 --strictPort",
    url: ORIGIN,
    reuseExistingServer: false,
    // The fixture route serves /data/ and /api/live; a bucket URL in the shell or .env would bypass it.
    env: { VITE_DATA_BASE: "/data/" },
  },
});
