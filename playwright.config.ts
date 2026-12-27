import { defineConfig, devices } from "@playwright/test";

const OFF_PORT = 3101;
const ON_PORT = 3102;
const ADULT_PORT = 3103;
const ADMIN_OFF_PORT = 3201;
const ADMIN_ON_PORT = 3202;
const ADMIN_PRODUCTION_PORT = 3203;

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
      name: "catalog",
      testMatch: "catalog.spec.ts",
      use: { baseURL: `http://localhost:${OFF_PORT}` },
    },
    {
      name: "indexing-on",
      testMatch: "indexing-on.spec.ts",
      use: { baseURL: `http://localhost:${ON_PORT}` },
    },
    {
      name: "adult",
      testMatch: "adult.spec.ts",
      use: { baseURL: `http://localhost:${ADULT_PORT}` },
    },
    {
      name: "admin-off",
      testMatch: "admin-off.spec.ts",
      use: { baseURL: `http://localhost:${ADMIN_OFF_PORT}` },
    },
    {
      name: "admin-on",
      testMatch: "admin-on.spec.ts",
      use: { baseURL: `http://localhost:${ADMIN_ON_PORT}` },
    },
    {
      name: "admin-production",
      testMatch: "admin-production.spec.ts",
      use: { baseURL: `http://localhost:${ADMIN_PRODUCTION_PORT}` },
    },
    // Cross-checks between the applications; needs all four servers.
    {
      name: "isolation",
      testMatch: "isolation.spec.ts",
      use: { baseURL: `http://localhost:${ADMIN_ON_PORT}` },
    },
  ],
  webServer: [
    {
      command: `node scripts/e2e-server.mjs adult ${ADULT_PORT}`,
      url: `http://localhost:${ADULT_PORT}`,
      timeout: 240_000,
      reuseExistingServer: false,
    },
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
    {
      command: `node scripts/e2e-admin-server.mjs off ${ADMIN_OFF_PORT}`,
      url: `http://localhost:${ADMIN_OFF_PORT}/robots.txt`,
      timeout: 240_000,
      reuseExistingServer: false,
    },
    {
      command: `node scripts/e2e-admin-server.mjs on ${ADMIN_ON_PORT}`,
      url: `http://localhost:${ADMIN_ON_PORT}/saude`,
      timeout: 240_000,
      reuseExistingServer: false,
    },
    {
      // The production host is not "localhost", so readiness is a TCP check (every HTTP answer is a 404
      // without the production Host header).
      command: `node scripts/e2e-admin-server.mjs production ${ADMIN_PRODUCTION_PORT}`,
      port: ADMIN_PRODUCTION_PORT,
      timeout: 240_000,
      reuseExistingServer: false,
    },
  ],
});
