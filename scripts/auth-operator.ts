import { loadLocalEnv, getDatabaseUrl } from "../src/db/config.ts";
import { createPool } from "../src/db/client.ts";
import {
  cancelRoleGrant,
  completeRoleGrant,
  openRoleGrant,
  revokeRoleAssignment,
  validateRoleGrant,
} from "../src/auth/role-operator.ts";
import {
  approveRecovery,
  assertOperatorEnvironment,
  cancelRecovery,
  completeRecovery,
  configureAuth,
  createInvitedUser,
  disableUser,
  openRecovery,
  registerOperator,
  revokeOperator,
  type OperatorKind,
} from "../src/auth/operator.ts";
import {
  CUSTODY_SLOTS,
  liftPreservationOrder,
  registerLegalReview,
  registerPreservationOrder,
  type CustodySlot,
} from "../src/auth/legal-operator.ts";

// Operator commands for stage S2. They run on a trusted machine with the migration owner's
// connection (DATABASE_URL); there is no route or interface for any of them. Tokens are printed
// ONCE and never stored: deliver them out of band.
//   auth:operator configure <rpId> <origin>[,<origin>...]
//   auth:operator invite <email> <display name> [--emergency]
//   auth:operator operator-register <label> <responsible|emergency_authorizer>   (token shown once)
//   auth:operator operator-revoke <operatorId>
//   auth:operator recovery-open <userId> <operatorId> [--emergency <authorizerId>]
//   auth:operator recovery-approve <requestId> <approverUserId> <validatorOperatorId>
//   auth:operator role-open <userId> <role> <scope> <openerOperatorId> [days<=180]
//   auth:operator role-validate <requestId> <validatorOperatorId>     (risky roles: two other people)
//   auth:operator role-complete <requestId> <openerOperatorId>
//   auth:operator role-revoke <assignmentId> <operatorId> <reason>
//   auth:operator role-cancel <requestId>
//   (Roles are granted and revoked ONLY here in S3; the same proof-token rules apply.)
//   Proof tokens are read from the environment, never from arguments: AUTH_OPERATOR_TOKEN (opener or
//   validator) and AUTH_EMERGENCY_TOKEN (emergency authorizer). Each responsible person runs their own
//   invocation with their own token; one person cannot validate both approvers (except in the emergency
//   procedure, which needs the authorizer's token).
//   auth:operator recovery-cancel <requestId> <reason>
//   auth:operator recovery-complete <requestId> <who completes>
// Recovery is operator-only until S3: no session, passkey or verifier call can approve or complete it.
// This process never reads .env.auth-verifier.local and refuses to run if the verifier's secrets are
// in its environment (the operator and the verifier must not share a process or a secret).
//   auth:operator disable <userId> <reason>
//   auth:operator legal-review-register <reportId> <release_approved|preserve_required> <sha256-hex> <slot> <days 1-30> <registrarOperatorId> <countersignerOperatorId>
//   auth:operator preservation-register <report|community> <targetId> <sha256-hex> <slot> <registrarOperatorId> <countersignerOperatorId>
//   auth:operator preservation-lift <orderId> <reviewId> <lifterOperatorId> <countersignerOperatorId>
//   (Phase 0012. Two DIFFERENT responsible people sign every legal record: the registrar's proof token is
//   read from AUTH_OPERATOR_TOKEN and the countersigner's from AUTH_COUNTERSIGN_TOKEN, never from arguments.
//   The document stays with its custodian; only its SHA-256 digest and the custody slot
//   (counsel_vault, owner_vault, external_escrow) are recorded.)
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
  } else if (command === "operator-register" && args[0] && args[1]) {
    if (args[1] !== "responsible" && args[1] !== "emergency_authorizer")
      throw new Error("invalid kind");
    const created = await registerOperator(pool, args[0], args[1] as OperatorKind);
    console.log(
      `operator ${created.operatorId} registered. Proof token (shown once, deliver out of band):`,
    );
    console.log(created.token);
  } else if (command === "operator-revoke" && args[0]) {
    await revokeOperator(pool, Number(args[0]));
    console.log("operator identity revoked");
  } else if (command === "recovery-open" && args[0] && args[1]) {
    const token = process.env.AUTH_OPERATOR_TOKEN;
    if (!token) throw new Error("AUTH_OPERATOR_TOKEN is not set");
    const flag = args.indexOf("--emergency");
    let emergency: { id: number; token: string } | undefined;
    if (flag >= 0) {
      const authorizerToken = process.env.AUTH_EMERGENCY_TOKEN;
      if (!args[flag + 1] || !authorizerToken)
        throw new Error("the emergency procedure needs an authorizer id and AUTH_EMERGENCY_TOKEN");
      emergency = { id: Number(args[flag + 1]), token: authorizerToken };
    }
    const id = await openRecovery(pool, Number(args[0]), { id: Number(args[1]), token }, emergency);
    console.log(
      `recovery request ${id} opened${emergency ? " (EMERGENCY procedure)" : ""}; it can be completed after 24 hours with two approvals`,
    );
  } else if (command === "recovery-approve" && args[0] && args[1] && args[2]) {
    const token = process.env.AUTH_OPERATOR_TOKEN;
    if (!token) throw new Error("AUTH_OPERATOR_TOKEN is not set");
    await approveRecovery(pool, Number(args[0]), Number(args[1]), { id: Number(args[2]), token });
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
  } else if (command === "role-open" && args[0] && args[1] && args[2] && args[3]) {
    const token = process.env.AUTH_OPERATOR_TOKEN;
    if (!token) throw new Error("AUTH_OPERATOR_TOKEN is not set");
    const id = await openRoleGrant(
      pool,
      {
        userId: Number(args[0]),
        role: args[1],
        scope: args[2],
        days: args[4] ? Number(args[4]) : undefined,
      },
      { id: Number(args[3]), token },
    );
    console.log(`role grant request ${id} opened; it grants nothing until completed`);
  } else if (command === "role-validate" && args[0] && args[1]) {
    const token = process.env.AUTH_OPERATOR_TOKEN;
    if (!token) throw new Error("AUTH_OPERATOR_TOKEN is not set");
    await validateRoleGrant(pool, Number(args[0]), { id: Number(args[1]), token });
    console.log("validation recorded");
  } else if (command === "role-complete" && args[0] && args[1]) {
    const token = process.env.AUTH_OPERATOR_TOKEN;
    if (!token) throw new Error("AUTH_OPERATOR_TOKEN is not set");
    const id = await completeRoleGrant(pool, Number(args[0]), { id: Number(args[1]), token });
    console.log(
      `role assignment ${id} created (permissions stay reserved until a later stage enables them)`,
    );
  } else if (command === "role-revoke" && args[0] && args[1] && args[2]) {
    const token = process.env.AUTH_OPERATOR_TOKEN;
    if (!token) throw new Error("AUTH_OPERATOR_TOKEN is not set");
    await revokeRoleAssignment(pool, Number(args[0]), { id: Number(args[1]), token }, args[2]);
    console.log("role assignment revoked");
  } else if (command === "role-cancel" && args[0]) {
    await cancelRoleGrant(pool, Number(args[0]));
    console.log("role grant request cancelled");
  } else if (
    (command === "legal-review-register" && args.length >= 7) ||
    (command === "preservation-register" && args.length >= 6)
  ) {
    const token = process.env.AUTH_OPERATOR_TOKEN;
    const counter = process.env.AUTH_COUNTERSIGN_TOKEN;
    if (!token || !counter)
      throw new Error("AUTH_OPERATOR_TOKEN and AUTH_COUNTERSIGN_TOKEN must be set");
    const review = command === "legal-review-register";
    const hex = args[review ? 2 : 2]!;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("the digest must be 64 hex characters");
    const slot = args[3]! as CustodySlot;
    if (!(CUSTODY_SLOTS as readonly string[]).includes(slot))
      throw new Error("unknown custody slot");
    const digest = Buffer.from(hex, "hex");
    const ids = review ? [args[5]!, args[6]!] : [args[4]!, args[5]!];
    const a = { id: Number(ids[0]), token };
    const b = { id: Number(ids[1]), token: counter };
    if (review) {
      if (args[1] !== "release_approved" && args[1] !== "preserve_required")
        throw new Error("invalid outcome");
      const created = await registerLegalReview(
        pool,
        {
          reportId: Number(args[0]),
          outcome: args[1],
          documentDigest: digest,
          custodySlot: slot,
          days: Number(args[4]),
        },
        a,
        b,
      );
      console.log(`legal review ${created.id} registered. Opaque reference: ${created.ref}`);
    } else {
      if (args[0] !== "report" && args[0] !== "community") throw new Error("invalid scope");
      const created = await registerPreservationOrder(
        pool,
        { scope: args[0], targetId: Number(args[1]), documentDigest: digest, custodySlot: slot },
        a,
        b,
      );
      console.log(`preservation order ${created.id} registered (reference ${created.ref})`);
    }
  } else if (command === "preservation-lift" && args.length >= 4) {
    const token = process.env.AUTH_OPERATOR_TOKEN;
    const counter = process.env.AUTH_COUNTERSIGN_TOKEN;
    if (!token || !counter)
      throw new Error("AUTH_OPERATOR_TOKEN and AUTH_COUNTERSIGN_TOKEN must be set");
    await liftPreservationOrder(
      pool,
      Number(args[0]),
      Number(args[1]),
      { id: Number(args[2]), token },
      { id: Number(args[3]), token: counter },
    );
    console.log("preservation order lifted");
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
