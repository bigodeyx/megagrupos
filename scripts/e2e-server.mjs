// Builds and serves the app for E2E tests with a given indexing mode, in one process
// (so the test runner can stop it cleanly on every OS). Usage: node e2e-server.mjs <on|off> <port>
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:http";

const [mode, portArg] = process.argv.slice(2);
if (!["on", "off", "adult"].includes(mode) || !portArg) {
  console.error("Usage: node scripts/e2e-server.mjs <on|off|adult> <port>");
  process.exit(1);
}
const port = Number(portArg);

process.env.NEXT_DIST_DIR = `.next-e2e-${mode}`;
process.env.SITE_INDEXING_ENABLED = mode === "on" ? "true" : "false";
process.env.NEXT_PUBLIC_SITE_URL =
  mode === "on" ? "https://megagrupos.example" : `http://localhost:${port}`;
// The adult section exists only in its own mode, on localhost.
process.env.ADULT_SECTION_ENABLED = mode === "adult" ? "true" : "false";
process.env.ADULT_CLIENT_ADDRESS = mode === "adult" ? "x-forwarded-for:1" : "";
process.env.ADULT_INDEXING_ENABLED = "false";
process.env.NEXT_TELEMETRY_DISABLED = "1";
// Real services configured in .env.local are never used by the tests: a variable that is already
// set, even empty, is not replaced by the file.
for (const name of [
  "ADULT_DATABASE_URL",
  "ADULT_AGE_PROVIDER",
  "ADULT_DIDIT_API_KEY",
  "ADULT_ALERT_BOT_TOKEN",
  "ADULT_ALERT_CHAT_ID",
  "ADULT_GATE_SECRET",
]) {
  process.env[name] = "";
}
// Synthetic catalogue: the published one (data/catalog.json) is never used by the tests.
process.env.CATALOG_FILE = "tests/fixtures/catalog.synthetic.json";

const require = createRequire(import.meta.url);
execFileSync(process.execPath, [require.resolve("next/dist/bin/next"), "build", "--webpack"], {
  stdio: "inherit",
  env: process.env,
});

const { default: next } = await import("next");
const app = next({ dev: false, dir: process.cwd(), hostname: "localhost", port });
await app.prepare();
const handle = app.getRequestHandler();
createServer((req, res) => handle(req, res)).listen(port, () => {
  console.log(`E2E server (indexing ${mode}) on http://localhost:${port}`);
});
