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
