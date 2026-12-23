// Runs the administrative Next.js application (admin/) as its own process: `node scripts/admin-next.mjs <dev|build|start>`.
// It never lets a variable of another process through: for dev and build they are removed from the
// environment (a developer shell often has the operator's DATABASE_URL); for start they are a REFUSAL,
// because a production start with them present is a deployment mistake (docs/STAGE-5-S5-PROPOSAL.md, 8.4).
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const FORBIDDEN = [
  "DATABASE_URL",
  "DATABASE_URL_APP",
  "DATABASE_URL_AUTH_VERIFIER",
  "DATABASE_ADMIN_URL",
  "AUTH_TOTP_KEY",
];
const [command] = process.argv.slice(2);
if (!["dev", "build", "start"].includes(command ?? "")) {
  console.error("Usage: node scripts/admin-next.mjs <dev|build|start>");
  process.exit(1);
}

const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
const present = FORBIDDEN.filter((name) => env[name] !== undefined);
if (present.length > 0) {
  if (command === "start") {
    console.error(`admin start refused: forbidden variable(s) present: ${present.join(", ")}`);
    process.exit(1);
  }
  for (const name of present) delete env[name];
}

const require = createRequire(import.meta.url);
const port = env.ADMIN_PORT ?? "3200";
const args = [require.resolve("next/dist/bin/next"), command, "admin"];
if (command !== "build") args.push("-p", port);
const result = spawnSync(process.execPath, args, { stdio: "inherit", env });
process.exit(result.status ?? 1);
