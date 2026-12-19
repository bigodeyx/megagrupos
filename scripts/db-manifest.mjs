// Regenerates db/schema-manifest.json from a freshly migrated disposable database. Run it only
// when a migration intentionally changes ownership, privileges, triggers, functions or
// constraints, and review the diff of the manifest in the same pull request.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const result = spawnSync(
  process.execPath,
  [
    vitest,
    "run",
    "--config",
    "vitest.integration.config.ts",
    "tests/integration/integrity-manifest.test.ts",
  ],
  { stdio: "inherit", env: { ...process.env, UPDATE_SCHEMA_MANIFEST: "true" } },
);
process.exit(result.status ?? 1);
