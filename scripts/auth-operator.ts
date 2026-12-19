import { existsSync } from "node:fs";
import { Pool } from "pg";
import { loadLocalEnv, getDatabaseUrl } from "../src/db/config.ts";
import { createPool } from "../src/db/client.ts";
import {
  configureAuth,
  createInvitedUser,
  disableUser,
  openRecovery,
} from "../src/auth/operator.ts";
import { parseKey } from "../src/auth/secret-box.ts";
import { createAuthVerifier } from "../src/auth-verifier/service.ts";

// Operator commands for stage S2. They run on a trusted machine with the migration owner's
// connection (DATABASE_URL); there is no route or interface for any of them. Tokens are printed
// ONCE and never stored: deliver them out of band.
//   auth:operator configure <rpId> <origin>[,<origin>...]
//   auth:operator invite <email> <display name> [--emergency]
//   auth:operator recovery-open <userId> <who opened it>
//   auth:operator recovery-complete <requestId>   (needs .env.auth-verifier.local)
//   auth:operator disable <userId> <reason>
loadLocalEnv();
const [command, ...args] = process.argv.slice(2);
const pool = createPool(getDatabaseUrl());
try {
  if (command === "configure" && args[0] && args[1]) {
    await configureAuth(pool, args[0], args[1].split(","));
    console.log("auth configuration saved");
  } else if (command === "invite" && args[0] && args[1]) {
    const created = await createInvitedUser(pool, {
      email: args[0],
      displayName: args[1],
      emergency: args.includes("--emergency"),
    });
    console.log(`user ${created.userId} invited. Enrollment token (shown once, valid 24 h):`);
    console.log(created.invitationToken);
  } else if (command === "recovery-open" && args[0] && args[1]) {
    const id = await openRecovery(pool, Number(args[0]), args[1]);
    console.log(
      `recovery request ${id} opened; it can be completed after 24 hours with two approvals`,
    );
  } else if (command === "recovery-complete" && args[0]) {
    if (existsSync(".env.auth-verifier.local")) process.loadEnvFile(".env.auth-verifier.local");
    const url = process.env.DATABASE_URL_AUTH_VERIFIER;
    if (!url) throw new Error("DATABASE_URL_AUTH_VERIFIER is not set");
    const verifierPool = new Pool({ connectionString: url, max: 1 });
    try {
      const service = createAuthVerifier({
        pool: verifierPool,
        rpId: "unused",
        rpName: "unused",
        origins: [],
        totpKey: parseKey(process.env.AUTH_TOTP_KEY, "AUTH_TOTP_KEY"),
        issuer: "MegaGrupos",
      });
      const result = await service.completeRecovery(Number(args[0]));
      if (!result.ok) throw new Error("recovery refused (delay, approvals or state)");
      console.log(
        "recovery completed; every credential of the user was revoked. Enrollment token (shown once):",
      );
      console.log(result.invitationToken);
    } finally {
      await verifierPool.end();
    }
  } else if (command === "disable" && args[0] && args[1]) {
    await disableUser(pool, Number(args[0]), args[1]);
    console.log("user disabled and every session, credential and factor revoked");
  } else {
    console.error("usage: see the header of scripts/auth-operator.ts");
    process.exitCode = 1;
  }
} catch (error) {
  console.error("Failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
} finally {
  await pool.end();
}
