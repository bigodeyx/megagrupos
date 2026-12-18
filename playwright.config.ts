import { defineConfig, devices } from "@playwright/test";

const OFF_PORT = 3101;
const ON_PORT = 3102;

export default defineConfig({
  testDir: "tests/e2e",
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { ...devices["Desktop Chrome"], javaScriptEnabled: false },
  projects: [
    {
      name: "indexing-off",
      testMatch: "indexing-off.spec.ts",
      use: { baseURL: `http://localhost:${OFF_PORT}` },
    },
    {
      name: "indexing-on",
      testMatch: "indexing-on.spec.ts",
      use: { baseURL: `http://localhost:${ON_PORT}` },
    },
  ],
  webServer: [
    {
      command: `node scripts/e2e-server.mjs off ${OFF_PORT}`,
      url: `http://localhost:${OFF_PORT}`,
      timeout: 240_000,
      reuseExistingServer: false,
    },
    {
      command: `node scripts/e2e-server.mjs on ${ON_PORT}`,
      url: `http://localhost:${ON_PORT}`,
      timeout: 240_000,
      reuseExistingServer: false,
    },
  ],
});
