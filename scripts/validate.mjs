// Runs every quality gate in order and stops at the first failure.
// Uses the package manager that launched this script (npm_execpath), so it works
// without a global `pnpm` on PATH (for example `corepack pnpm validate` on Windows).
import { spawnSync } from "node:child_process";

try {
  process.loadEnvFile(".env.local");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

// The integration step needs a database: it runs only when DATABASE_URL is set (always in CI, where it
// is a separate, mandatory job). A green `validate` WITHOUT that warning includes it; WITH it, it does not.
const steps = ["lint", "typecheck", "format:check", "test", "build", "admin:build", "test:e2e"];
if (process.env.DATABASE_URL) {
  steps.push("test:integration");
} else {
  console.warn("DATABASE_URL is not set: skipping test:integration (it always runs in CI).");
}
const execPath = process.env.npm_execpath;
const runner = execPath && /\.(c|m)?js$/.test(execPath) ? [process.execPath, execPath] : ["pnpm"];

for (const step of steps) {
  console.log(`\n==> pnpm ${step}`);
  const [command, ...prefix] = runner;
  const result = spawnSync(command, [...prefix, "run", step], {
    stdio: "inherit",
    shell: runner.length === 1 && process.platform === "win32",
  });
  if (result.status !== 0) {
    console.error(`\nvalidate failed at step: ${step}`);
    process.exit(result.status ?? 1);
  }
}
console.log("\nvalidate: all steps passed");
