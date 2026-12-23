// Builds and serves the ADMINISTRATIVE app for E2E tests, in one process (so the test runner can stop
// it on every OS). Usage: node scripts/e2e-admin-server.mjs <off|on|production> <port>
// "off" = ADMIN_AREA_ENABLED unset (fail closed). "on" = enabled for the local environment and
// "production" = enabled for the production environment (host admin.megagrupos.com, https), both with
// SYNTHETIC, throwaway settings generated here at run time: nothing real, nothing committed.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { join } from "node:path";

const [mode, portArg] = process.argv.slice(2);
if (!["on", "off", "production"].includes(mode) || !portArg) {
  console.error("Usage: node scripts/e2e-admin-server.mjs <off|on|production> <port>");
  process.exit(1);
}
const port = Number(portArg);

// A clean environment: only what the administrative app is allowed to see.
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
  NEXT_DIST_DIR: `.next-e2e-admin-${mode}`,
};
if (mode !== "off") {
  Object.assign(env, {
    ADMIN_AREA_ENABLED: "true",
    ADMIN_ENVIRONMENT: mode === "production" ? "production" : "local",
    ADMIN_HOST: mode === "production" ? "admin.megagrupos.com" : `localhost:${port}`,
    AUTH_CHANNEL_SECRET: randomBytes(32).toString("hex"),
    ADMIN_CSRF_SECRET: randomBytes(32).toString("hex"),
    DATABASE_URL_APP_ADMIN: "postgres://megagrupos_app_admin:CHANGE_ME@localhost:5432/synthetic",
  });
}
for (const [key, value] of Object.entries(env)) {
  if (value === undefined) delete env[key];
}
Object.assign(process.env, env);
for (const key of Object.keys(process.env)) {
  if (!(key in env)) delete process.env[key];
}

const require = createRequire(import.meta.url);
const directory = join(process.cwd(), "admin");
execFileSync(process.execPath, [require.resolve("next/dist/bin/next"), "build", directory], {
  stdio: "inherit",
  env: process.env,
});

const { default: next } = await import("next");
const app = next({ dev: false, dir: directory, hostname: "localhost", port });
await app.prepare();
const handle = app.getRequestHandler();
createServer((req, res) => handle(req, res)).listen(port, () => {
  console.log(`E2E admin server (area ${mode}) on http://localhost:${port}`);
});
