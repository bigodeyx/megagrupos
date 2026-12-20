import type { Pool } from "pg";
import { generateToken, hashToken } from "./tokens.ts";

/**
 * Operator-only helpers. They run with the migration owner's connection (never the application's
 * nor the verifier's), from a trusted machine, and never from the web application. There is no
 * route, form or API for any of this.
 */
export async function configureAuth(pool: Pool, rpId: string, origins: string[]): Promise<void> {
  await pool.query(
    `INSERT INTO auth_config (id, rp_id, origins) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE SET rp_id = EXCLUDED.rp_id, origins = EXCLUDED.origins`,
    [rpId, origins],
  );
}

/** Creates an invited user and a single-use enrollment invitation; returns the token ONCE. */
export async function createInvitedUser(
  pool: Pool,
  input: { email: string; displayName: string; emergency?: boolean; ttlHours?: number },
): Promise<{ userId: number; invitationToken: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const created = await client.query<{ id: string }>(
      "INSERT INTO users (email, display_name, is_emergency) VALUES (lower(btrim($1)), $2, $3) RETURNING id",
      [input.email, input.displayName, input.emergency ?? false],
    );
    const userId = Number(created.rows[0]!.id);
    const invitationToken = generateToken();
    await client.query(
      `INSERT INTO invitations (user_id, token_hash, purpose, expires_at)
       VALUES ($1, $2, 'enroll', now() + make_interval(hours => $3))`,
      [userId, hashToken(invitationToken), input.ttlHours ?? 24],
    );
    await client.query("COMMIT");
    return { userId, invitationToken };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Opens an administrator recovery request; it can be completed only after the 24-hour delay. */
export async function openRecovery(
  pool: Pool,
  subjectUserId: number,
  openedBy: string,
): Promise<number> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO recovery_requests (subject_user_id, opened_by, opened_at, not_before)
     VALUES ($1, $2, now(), now() + interval '24 hours') RETURNING id`,
    [subjectUserId, openedBy],
  );
  return Number(result.rows[0]!.id);
}

/**
 * Records that the operator validated, out of band, a responsible person as an approver of this
 * recovery. Until S3 defines who may approve, this is the ONLY way to approve: no session, passkey
 * or verifier call can. The database refuses the subject, inactive users and closed requests.
 */
export async function approveRecovery(
  pool: Pool,
  requestId: number,
  approverUserId: number,
  attestedBy: string,
): Promise<void> {
  await pool.query(
    "INSERT INTO recovery_approvals (request_id, approver_user_id, attested_by) VALUES ($1, $2, $3)",
    [requestId, approverUserId, attestedBy],
  );
}

export async function cancelRecovery(pool: Pool, requestId: number, reason: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      "UPDATE recovery_requests SET cancelled_at = now() WHERE id = $1 AND cancelled_at IS NULL AND completed_at IS NULL RETURNING subject_user_id",
      [requestId],
    );
    if (updated.rowCount !== 1) throw new Error("recovery request is not open");
    await client.query(
      "INSERT INTO auth_events (kind, user_id, detail) VALUES ('recovery_cancelled', $1, jsonb_build_object('request', $2::bigint, 'reason', $3::text))",
      [updated.rows[0].subject_user_id, requestId, reason],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Completes a recovery: the database trigger refuses it before the delay and without two distinct
 * active approvers other than the subject. Everything that can authenticate the subject is revoked
 * and a single-use enrollment invitation is created, in one transaction. Returns the token ONCE.
 */
export async function completeRecovery(
  pool: Pool,
  requestId: number,
  completedBy: string,
): Promise<{ invitationToken: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const request = await client.query<{ subject_user_id: string }>(
      "SELECT subject_user_id FROM recovery_requests WHERE id = $1 AND cancelled_at IS NULL AND completed_at IS NULL",
      [requestId],
    );
    if (request.rowCount !== 1) throw new Error("recovery request is not open");
    const userId = Number(request.rows[0]!.subject_user_id);
    // Lock order: users, then credentials and sessions (same as the verifier).
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
    // The trigger refuses here (before the delay, fewer than two approvers) and rolls everything back.
    await client.query("UPDATE recovery_requests SET completed_at = now() WHERE id = $1", [
      requestId,
    ]);
    const reason = "admin_recovery";
    await client.query(
      "UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL",
      [userId, reason],
    );
    await client.query(
      "UPDATE webauthn_credentials SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL",
      [userId, reason],
    );
    await client.query(
      "UPDATE totp_factors SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
      [userId],
    );
    await client.query(
      "UPDATE recovery_codes SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND used_at IS NULL",
      [userId],
    );
    await client.query(
      "UPDATE invitations SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND used_at IS NULL",
      [userId],
    );
    await client.query(
      "UPDATE users SET state = 'recovering' WHERE id = $1 AND state <> 'disabled'",
      [userId],
    );
    const invitationToken = generateToken();
    await client.query(
      "INSERT INTO invitations (user_id, token_hash, purpose, created_by, expires_at) VALUES ($1, $2, 'recovery', $3, now() + interval '24 hours')",
      [userId, hashToken(invitationToken), "recovery_request:" + requestId],
    );
    await client.query(
      "INSERT INTO auth_events (kind, user_id, detail) VALUES ('sessions_revoked_all', $1, jsonb_build_object('reason', $2::text)), ('recovery_completed', $1, jsonb_build_object('request', $3::bigint, 'by', $4::text))",
      [userId, reason, requestId, completedBy],
    );
    await client.query("COMMIT");
    return { invitationToken };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The operator process holds the owner's connection and must never hold the verifier's secrets: a
 * compromise of one must not give the other. Refuses to run when any of them is in the environment.
 */
export const VERIFIER_ONLY_VARIABLES = [
  "DATABASE_URL_AUTH_VERIFIER",
  "AUTH_TOTP_KEY",
  "AUTH_CHANNEL_SECRET",
] as const;
export function assertOperatorEnvironment(env: Record<string, string | undefined>): void {
  const present = VERIFIER_ONLY_VARIABLES.filter(
    (name) => env[name] !== undefined && env[name] !== "",
  );
  if (present.length > 0) {
    throw new Error(
      "Refusing to run: the operator must not hold the verifier's secrets (" +
        present.join(", ") +
        ")",
    );
  }
}

/** Disables a user and ends everything that authenticates them, in one transaction. */
export async function disableUser(pool: Pool, userId: number, reason: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
    await client.query("UPDATE users SET state = 'disabled', disabled_at = now() WHERE id = $1", [
      userId,
    ]);
    await client.query(
      "UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL",
      [userId, reason],
    );
    await client.query(
      "UPDATE webauthn_credentials SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL",
      [userId, reason],
    );
    await client.query(
      "UPDATE totp_factors SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
      [userId],
    );
    await client.query(
      "UPDATE invitations SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND used_at IS NULL",
      [userId],
    );
    await client.query(
      "INSERT INTO auth_events (kind, user_id, detail) VALUES ('user_disabled', $1, jsonb_build_object('reason', $2::text))",
      [userId, reason],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
