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
      const inserted = await client.query<{ id: string; checked_at: string }>(
        `INSERT INTO verification_logs (community_id, outcome, method, evidence_summary, checked_at)
         VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, clock_timestamp())) RETURNING id, checked_at::text AS checked_at`,
        [communityId.value, outcome.value, method.value, evidence.value, input.checkedAt ?? null],
      );
      // Kept as text: a JS Date would round the microseconds the database stores.
      const row = inserted.rows[0] as { id: string; checked_at: string };
      const state = await client.query<{ same: boolean }>(
        `SELECT (last_verified_at = $2::timestamptz AND verification_status = $3) AS same
           FROM communities WHERE id = $1`,
        [communityId.value, row.checked_at, outcome.value],
      );
      return success({
        id: Number(row.id),
        appliedToCommunity: state.rows[0]?.same === true,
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
