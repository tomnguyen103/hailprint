import { defineConfig } from "@playwright/test";
import { baseConfig } from "./playwright.config";

const PROD_ORIGIN = "http://127.0.0.1:4174";

export default defineConfig({
  ...baseConfig,
  use: { baseURL: PROD_ORIGIN },
  webServer: {
    command: "npm run build && npm run preview -- --host 127.0.0.1 --port 4174 --strictPort",
    url: PROD_ORIGIN,
    reuseExistingServer: false,
    // Bake /data/ into the production bundle so E2E intercepts /data/ on Windows cmd.exe.
    env: { VITE_DATA_BASE: "/data/" },
  },
});
