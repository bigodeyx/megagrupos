import type { Pool, PoolClient } from "pg";
import type { OperatorProof } from "./operator.ts";

/**
 * Operator-only role management (S3). Roles are granted and revoked ONLY here, with the owner
 * connection AND the proof token of a registered responsible person; there is no function for any
 * login role and no route. PostgreSQL triggers enforce every rule again (identity, independence of
 * validators for risky roles, the 180-day limit, no adult scope, one use per request), so a bug here
 * cannot widen what is allowed. Proof tokens travel as parameters, are cleared by the triggers and
 * are never stored, logged or printed.
 *
 * Lock order (shared with the authorization function): users -> sessions -> role_assignments.
 */
export const MAX_GRANT_DAYS = 180;

const proofOf = (token: string): Buffer => Buffer.from(token, "utf8");

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface RoleGrantInput {
  userId: number;
  role: string;
  scope: string;
  /** Validity in days, 1 to 180. Renewal is a new request. */
  days?: number;
}

/** Opens a grant request. Does not grant anything. */
export async function openRoleGrant(
  pool: Pool,
  input: RoleGrantInput,
  opener: OperatorProof,
): Promise<number> {
  const days = input.days ?? MAX_GRANT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_GRANT_DAYS) {
    throw new Error("validity must be 1 to 180 days");
  }
  return inTransaction(pool, async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO role_grant_requests (user_id, role, scope, opened_by, opener_proof, opened_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, now(), now() + make_interval(days => $6)) RETURNING id`,
      [input.userId, input.role, input.scope, opener.id, proofOf(opener.token), days],
    );
    const id = Number(result.rows[0]!.id);
    await client.query(
      `INSERT INTO auth_events (kind, user_id, detail)
       VALUES ('role_grant_opened', $1, jsonb_build_object('request', $2::bigint, 'role', $3::text, 'scope', $4::text, 'opened_by', $5::bigint))`,
      [input.userId, id, input.role, input.scope, opener.id],
    );
    return id;
  });
}

/** One independent validation by a registered responsible person other than the opener. */
export async function validateRoleGrant(
  pool: Pool,
  requestId: number,
  validator: OperatorProof,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query(
      "INSERT INTO role_grant_approvals (request_id, validated_by, validator_proof) VALUES ($1, $2, $3)",
      [requestId, validator.id, proofOf(validator.token)],
    );
    await client.query(
      "INSERT INTO auth_events (kind, detail) VALUES ('role_grant_validated', jsonb_build_object('request', $1::bigint, 'validated_by', $2::bigint))",
      [requestId, validator.id],
    );
  });
}

export async function cancelRoleGrant(pool: Pool, requestId: number): Promise<void> {
  const result = await pool.query(
    "UPDATE role_grant_requests SET cancelled_at = now() WHERE id = $1 AND cancelled_at IS NULL AND NOT EXISTS (SELECT 1 FROM role_assignments a WHERE a.grant_request_id = $1)",
    [requestId],
  );
  if (result.rowCount !== 1) throw new Error("grant request is not open");
}

/**
 * Completes a request by the opener (authenticated again). A renewal revokes the previous live
 * assignment of the same (user, role, scope) in the same transaction. Returns the assignment id.
 */
export async function completeRoleGrant(
  pool: Pool,
  requestId: number,
  opener: OperatorProof,
): Promise<number> {
  return inTransaction(pool, async (client) => {
    const request = await client.query<{ user_id: string; role: string; scope: string }>(
      "SELECT user_id, role, scope FROM role_grant_requests WHERE id = $1 AND cancelled_at IS NULL",
      [requestId],
    );
    const row = request.rows[0];
    if (!row) throw new Error("grant request is not open");
    const userId = Number(row.user_id);
    // 1. users (the recipient), first in the global order.
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
    // 2. role_assignments: revoke the previous live one (renewal), in the same transaction.
    const previous = await client.query<{ id: string }>(
      "SELECT id FROM role_assignments WHERE user_id = $1 AND role = $2 AND scope = $3 AND revoked_at IS NULL FOR UPDATE",
      [userId, row.role, row.scope],
    );
    for (const old of previous.rows) {
      await client.query(
        "UPDATE role_assignments SET revoked_at = now(), revoked_by_operator = $2, revoke_proof = $3, revoked_reason = 'renewed' WHERE id = $1",
        [old.id, opener.id, proofOf(opener.token)],
      );
      await client.query(
        "INSERT INTO auth_events (kind, user_id, detail) VALUES ('role_revoked', $1, jsonb_build_object('assignment', $2::bigint, 'revoked_by', $3::bigint, 'reason', 'renewed'))",
        [userId, old.id, opener.id],
      );
    }
    // Built from the stored request (not from a JS Date): timestamps keep their full precision.
    const granted = await client.query<{ id: string }>(
      `INSERT INTO role_assignments
         (user_id, role, scope, granted_at, expires_at, granted_via, granted_by_operator, grant_request_id, grant_proof)
       SELECT user_id, role, scope, now(), expires_at, 'operator', $2, id, $3
         FROM role_grant_requests WHERE id = $1 RETURNING id`,
      [requestId, opener.id, proofOf(opener.token)],
    );
    const id = Number(granted.rows[0]!.id);
    await client.query(
      "INSERT INTO auth_events (kind, user_id, detail) VALUES ('role_granted', $1, jsonb_build_object('assignment', $2::bigint, 'request', $3::bigint, 'role', $4::text, 'scope', $5::text))",
      [userId, id, requestId, row.role, row.scope],
    );
    return id;
  });
}

/** Revokes an assignment now. One authenticated responsible person suffices (reducing power is safe). */
export async function revokeRoleAssignment(
  pool: Pool,
  assignmentId: number,
  operator: OperatorProof,
  reason: string,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const found = await client.query<{ user_id: string }>(
      "SELECT user_id FROM role_assignments WHERE id = $1 AND revoked_at IS NULL",
      [assignmentId],
    );
    if (found.rowCount !== 1) throw new Error("assignment not found or already revoked");
    const userId = Number(found.rows[0]!.user_id);
    // users first, then the assignment row (same order as an authorization in flight).
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const updated = await client.query(
      "UPDATE role_assignments SET revoked_at = now(), revoked_by_operator = $2, revoke_proof = $3, revoked_reason = $4 WHERE id = $1 AND revoked_at IS NULL",
      [assignmentId, operator.id, proofOf(operator.token), reason],
    );
    if (updated.rowCount !== 1) throw new Error("assignment not found or already revoked");
    await client.query(
      "INSERT INTO auth_events (kind, user_id, detail) VALUES ('role_revoked', $1, jsonb_build_object('assignment', $2::bigint, 'revoked_by', $3::bigint))",
      [userId, assignmentId, operator.id],
    );
  });
}
