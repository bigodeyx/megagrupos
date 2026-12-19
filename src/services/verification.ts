import type { Pool } from "pg";
import { VERIFICATION_METHODS, VERIFICATION_OUTCOMES } from "../db/schema/catalog-values.ts";
import { failure, success, type Actor, type ServiceResult } from "./result.ts";
import { Abort, inTransaction, pgError } from "./transaction.ts";
import { oneOf, optionalText, positiveId } from "./validation.ts";

export interface RecordVerificationInput {
  communityId: number;
  outcome: string;
  method: string;
  /** Short and free of personal data. */
  evidenceSummary?: string | null;
  /** Defaults to the database clock; never in the future. */
  checkedAt?: Date;
}

export interface RecordedVerification {
  id: number;
  /** True when this check updated the community record (a newer, conclusive check). */
  appliedToCommunity: boolean;
}

/**
 * Records a verification and, in the same transaction, lets the database trigger update the
 * community when the check is conclusive and the newest. No network request is ever made.
 * A format check cannot confirm that a group exists, so it never records `active`.
 */
export async function recordVerification(
  pool: Pool,
  input: RecordVerificationInput,
  _actor: Actor = null,
): Promise<ServiceResult<RecordedVerification>> {
  const communityId = positiveId("communityId", input.communityId);
  if (!communityId.ok) return communityId;
  const outcome = oneOf("outcome", input.outcome, VERIFICATION_OUTCOMES);
  if (!outcome.ok) return outcome;
  const method = oneOf("method", input.method, VERIFICATION_METHODS);
  if (!method.ok) return method;
  const evidence = optionalText("evidenceSummary", input.evidenceSummary, 280);
  if (!evidence.ok) return evidence;
  if (input.checkedAt !== undefined && Number.isNaN(input.checkedAt.getTime())) {
    return failure("validation_failed", "checkedAt is not a valid date", "checkedAt");
  }
  if (method.value === "format_check" && outcome.value === "active") {
    return failure(
      "format_check_cannot_confirm",
      "a format check cannot confirm that a group or channel exists",
    );
  }

  return inTransaction(pool, async (client) => {
    try {
      // Lock the community first: concurrent verifications of it are serialised here, so the
      // state read before and after our insert is exactly what OUR insert caused (the database
      // trigger applies only a conclusive check that is strictly newer than the current one).
      const before = await client.query<{ at: string | null }>(
        "SELECT last_verified_at::text AS at FROM communities WHERE id = $1 FOR UPDATE",
        [communityId.value],
      );
      if (before.rows.length === 0) {
        throw new Abort("community_not_found", "no such community");
      }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO verification_logs (community_id, outcome, method, evidence_summary, checked_at)
         VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, clock_timestamp())) RETURNING id`,
        [communityId.value, outcome.value, method.value, evidence.value, input.checkedAt ?? null],
      );
      // Compared as text: a JS Date would round the microseconds the database stores.
      const after = await client.query<{ at: string | null; changed: boolean }>(
        `SELECT last_verified_at::text AS at, last_verified_at IS DISTINCT FROM $2::timestamptz AS changed
           FROM communities WHERE id = $1`,
        [communityId.value, before.rows[0]?.at ?? null],
      );
      return success({
        id: Number((inserted.rows[0] as { id: string }).id),
        appliedToCommunity: after.rows[0]?.changed === true,
      });
    } catch (error) {
      const { code, constraint } = pgError(error);
      if (code === "23503") throw new Abort("community_not_found", "no such community");
      if (code === "23514" && constraint === "verification_logs_checked_at_not_future") {
        throw new Abort("checked_at_in_future", "a verification cannot be dated in the future");
      }
      throw error;
    }
  });
}
