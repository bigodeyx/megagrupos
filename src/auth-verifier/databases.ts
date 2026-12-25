import { Pool } from "pg";
import { createGatedDatabase, DATABASE_POOL_OPTIONS, VERIFIER_LIMITS } from "./gate.ts";

/** The verifier's pool, wired as the process uses it. */
export function openVerifierDatabases(connectionString: string, onError: (error: Error) => void) {
  const main = new Pool({ connectionString, ...DATABASE_POOL_OPTIONS });
  main.on("error", onError);
  return {
    main,
    service: {
      pool: createGatedDatabase(main, { deadlineMs: VERIFIER_LIMITS.commandDeadlineMs }),
    },
  };
}
