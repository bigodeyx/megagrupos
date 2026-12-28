import { Pool } from "pg";
import {
  createGatedDatabase,
  DATABASE_POOL_OPTIONS,
  FAILURE_POOL_OPTIONS,
  VERIFIER_LIMITS,
} from "./gate.ts";

/**
 * The verifier's two connection pools, wired as the process uses them. The reserved connection takes
 * the two statements that end a TOTP login: writing the failure, and accepting the code. Both wait
 * for a locked row in the same way, so the answer does not tell a right code from a wrong one.
 * Writing a failure is allowed after the deadline; accepting a code is not.
 */
export function openVerifierDatabases(connectionString: string, onError: (error: Error) => void) {
  const main = new Pool({ connectionString, ...DATABASE_POOL_OPTIONS });
  const reserved = new Pool({ connectionString, ...FAILURE_POOL_OPTIONS });
  main.on("error", onError);
  reserved.on("error", onError);
  const deadlineMs = VERIFIER_LIMITS.commandDeadlineMs;
  return {
    main,
    reserved,
    service: {
      pool: createGatedDatabase(main, { deadlineMs }),
      failureLog: createGatedDatabase(reserved, { deadlineMs: null }),
      totpAcceptance: createGatedDatabase(reserved, { deadlineMs }),
    },
  };
}
