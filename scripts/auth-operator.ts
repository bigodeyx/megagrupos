import { loadLocalEnv, getDatabaseUrl } from "../src/db/config.ts";
import { createPool } from "../src/db/client.ts";
import {
  approveRecovery,
  assertOperatorEnvironment,
  cancelRecovery,
  completeRecovery,
  configureAuth,
  createInvitedUser,
  disableUser,
  openRecovery,
} from "../src/auth/operator.ts";

// Operator commands for stage S2. They run on a trusted machine with the migration owner's
// connection (DATABASE_URL); there is no route or interface for any of them. Tokens are printed
// ONCE and never stored: deliver them out of band.
//   auth:operator configure <rpId> <origin>[,<origin>...]
//   auth:operator invite <email> <display name> [--emergency]
//   auth:operator recovery-open <userId> <who opened it>
//   auth:operator recovery-approve <requestId> <approverUserId> <who validated them out of band>
//   auth:operator recovery-cancel <requestId> <reason>
//   auth:operator recovery-complete <requestId> <who completes>
// Recovery is operator-only until S3: no session, passkey or verifier call can approve or complete it.
// This process never reads .env.auth-verifier.local and refuses to run if the verifier's secrets are
// in its environment (the operator and the verifier must not share a process or a secret).
//   auth:operator disable <userId> <reason>
loadLocalEnv();
try {
  assertOperatorEnvironment(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Refusing to run");
  process.exit(1);
}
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
  } else if (command === "recovery-approve" && args[0] && args[1] && args[2]) {
    await approveRecovery(pool, Number(args[0]), Number(args[1]), args[2]);
    console.log("approval recorded");
  } else if (command === "recovery-cancel" && args[0] && args[1]) {
    await cancelRecovery(pool, Number(args[0]), args[1]);
    console.log("recovery cancelled");
  } else if (command === "recovery-complete" && args[0] && args[1]) {
    const result = await completeRecovery(pool, Number(args[0]), args[1]);
    console.log(
      "recovery completed; every credential of the user was revoked. Enrollment token (shown once):",
    );
    console.log(result.invitationToken);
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
