import { forbiddenPresent, readAdminConfig } from "./lib/config";

/**
 * Start-up check (docs/STAGE-5-S5-PROPOSAL.md, 8.4): the process refuses to start when a variable
 * of another process is present, or when the area is enabled with a missing or malformed setting.
 * Messages carry variable NAMES only, never values.
 */
export function register() {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const result = readAdminConfig(process.env);
  if (result.state === "invalid") {
    throw new Error(`administrative area refused to start: ${result.problems.join("; ")}`);
  }
  if (forbiddenPresent(process.env).length > 0) {
    throw new Error("administrative area refused to start: forbidden variable present");
  }
}
