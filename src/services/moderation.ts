import type { Pool } from "pg";
import { slugCandidates } from "../domain/slug.ts";
import { failure, success, type ServiceResult } from "./result.ts";
import { pgError } from "./transaction.ts";
import { oneOf, positiveId } from "./validation.ts";

/**
 * Human moderation of submissions and the audit read (S4, phase 0010). Every function here only
 * calls ONE database function with the HASH of a session token (never the token) and translates its
 * typed errors. Authorization, authorship, the decision, the event and the hash chain all happen
 * inside the database, in one transaction: this module can neither widen nor skip any of it. There is
 * no actor, role, permission or scope parameter anywhere. It is internal (no route imports it) and
 * nothing here is enabled for real use before the activation conditions of S2 to S4 are met.
 *
 * The older structural functions of submissions.ts (null actor) write directly and are for tests and
 * synthetic data only; they refuse a human actor.
 */

/** The SHA-256 hash of a session token, produced by the authentication layer (hashToken). */
export interface ModerationSession {
  readonly tokenHash: Buffer;
}

const SLUG_ATTEMPTS = 20;
const MAX_CATEGORIES = 3;
const OUTCOMES = ["rejected", "duplicate", "spam"] as const;
const REASONS = ["policy", "invalid_link", "not_public", "wrong_type", "low_quality", "other"];

function sessionCheck(session: ModerationSession): ServiceResult<Buffer> {
  if (!Buffer.isBuffer(session.tokenHash) || session.tokenHash.length !== 32) {
    return failure("forbidden", "authorization denied");
  }
  return success(session.tokenHash);
}

/** Maps the typed errors of the database functions; anything else is an infrastructure failure. */
function translate<T>(error: unknown): ServiceResult<T> {
  const { code } = pgError(error);
  switch (code) {
    case "42501":
      return failure("forbidden", "authorization denied");
    case "MG001":
      return failure("submission_not_found", "no such submission");
    case "MG002":
      return failure("already_decided", "the submission is already decided");
    case "MG003":
      return failure("adult_not_supported", "adult content is not supported");
    case "MG004":
      return failure("invalid_categories", "invalid categories or slug candidate");
    case "MG005":
      return failure("slug_exhausted", "no free slug among the candidates");
    default:
      throw error;
  }
}

export interface ReviewItem {
  id: number;
  type: string;
  title: string;
  description: string | null;
  telegramUsername: string;
  normalizedTelegramUrl: string;
  language: string;
  proposedAgeRating: string;
  suggestedCategoryName: string | null;
  createdAt: Date;
}

interface ReviewRow {
  out_id: string;
  out_type: string;
  out_title: string;
  out_description: string | null;
  out_telegram_username: string;
  out_normalized_telegram_url: string;
  out_language: string;
  out_proposed_age_rating: string;
  out_suggested_category_name: string | null;
  out_created_at: Date;
}

const toReviewItem = (row: ReviewRow): ReviewItem => ({
  id: Number(row.out_id),
  type: row.out_type,
  title: row.out_title,
  description: row.out_description,
  telegramUsername: row.out_telegram_username,
  normalizedTelegramUrl: row.out_normalized_telegram_url,
  language: row.out_language,
  proposedAgeRating: row.out_proposed_age_rating,
  suggestedCategoryName: row.out_suggested_category_name,
  createdAt: row.out_created_at,
});

/** The review queue (permission submission.review). Never contains the contact or the raw URL. */
export async function listSubmissionsForReview(
  pool: Pool,
  session: ModerationSession,
  options: { after?: number; limit?: number } = {},
): Promise<ServiceResult<ReviewItem[]>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  try {
    const result = await pool.query<ReviewRow>(
      "SELECT * FROM moderation_list_submissions($1, $2, $3)",
      [hash.value, options.after ?? 0, options.limit ?? 50],
    );
    return success(result.rows.map(toReviewItem));
  } catch (error) {
    return translate(error);
  }
}

export async function getSubmissionForReview(
  pool: Pool,
  session: ModerationSession,
  submissionId: number,
): Promise<ServiceResult<ReviewItem>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("submissionId", submissionId);
  if (!id.ok) return id;
  try {
    const result = await pool.query<ReviewRow>("SELECT * FROM moderation_get_submission($1, $2)", [
      hash.value,
      id.value,
    ]);
    const row = result.rows[0];
    return row ? success(toReviewItem(row)) : failure("submission_not_found", "no such submission");
  } catch (error) {
    return translate(error);
  }
}

export interface ModerateApproveInput {
  submissionId: number;
  /** Decided by the moderator; only "general" exists in this phase. */
  ageRating: string;
  categoryIds: number[];
  primaryCategoryId: number;
  /** What the moderator saw in the queue; used only to propose slugs (the database enforces them). */
  title: string;
  type: "group" | "channel";
  telegramUsername: string;
}

export type ApprovalOutcome =
  { outcome: "approved"; communityId: number; slug: string } | { outcome: "duplicate" };

/** Approves a submission: a pending, general, non-synthetic community. Publishing is not done here. */
export async function approveSubmissionAs(
  pool: Pool,
  input: ModerateApproveInput,
  session: ModerationSession,
): Promise<ServiceResult<ApprovalOutcome>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("submissionId", input.submissionId);
  if (!id.ok) return id;
  const primary = positiveId("primaryCategoryId", input.primaryCategoryId);
  if (!primary.ok) return primary;
  const categoryIds = [...new Set(input.categoryIds)];
  for (const category of categoryIds) {
    const checked = positiveId("categoryIds", category);
    if (!checked.ok) return checked;
  }
  if (categoryIds.length === 0 || !categoryIds.includes(primary.value)) {
    return failure(
      "primary_category_required",
      "the primary category must be one of the categories",
    );
  }
  if (categoryIds.length > MAX_CATEGORIES) {
    return failure("too_many_categories", `at most ${MAX_CATEGORIES} categories`);
  }
  if (input.ageRating !== "general") {
    return failure("adult_not_supported", "adult content is not supported");
  }
  const slugs = slugCandidates(
    input.title,
    { type: input.type, username: input.telegramUsername },
    SLUG_ATTEMPTS,
  );
  try {
    const result = await pool.query<{
      out_outcome: string;
      out_community_id: string | null;
      out_slug: string | null;
    }>("SELECT * FROM moderation_approve_submission($1, $2, $3, $4, $5, $6)", [
      hash.value,
      id.value,
      input.ageRating,
      categoryIds,
      primary.value,
      slugs,
    ]);
    const row = result.rows[0];
    if (row?.out_outcome === "approved" && row.out_community_id && row.out_slug) {
      return success({
        outcome: "approved",
        communityId: Number(row.out_community_id),
        slug: row.out_slug,
      });
    }
    if (row?.out_outcome === "duplicate") return success({ outcome: "duplicate" });
    throw new Error("unexpected answer of moderation_approve_submission");
  } catch (error) {
    return translate(error);
  }
}

/** Rejects, or marks as duplicate or spam. `reason` only applies to "rejected". */
export async function rejectSubmissionAs(
  pool: Pool,
  input: { submissionId: number; outcome: (typeof OUTCOMES)[number]; reason?: string | null },
  session: ModerationSession,
): Promise<ServiceResult<{ status: string }>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  const id = positiveId("submissionId", input.submissionId);
  if (!id.ok) return id;
  const outcome = oneOf("outcome", input.outcome, OUTCOMES);
  if (!outcome.ok) return outcome;
  let reason: string | null = null;
  if (input.reason !== undefined && input.reason !== null) {
    const checked = oneOf("reason", input.reason, REASONS);
    if (!checked.ok) return checked;
    reason = checked.value;
  }
  if (outcome.value !== "rejected" && reason !== null) {
    return failure("validation_failed", "only a rejection has a reason", "reason");
  }
  try {
    const result = await pool.query<{ out_status: string }>(
      "SELECT * FROM moderation_reject_submission($1, $2, $3, $4)",
      [hash.value, id.value, outcome.value, reason],
    );
    return success({ status: (result.rows[0] as { out_status: string }).out_status });
  } catch (error) {
    return translate(error);
  }
}

export interface AuditEvent {
  id: number;
  createdAt: Date;
  action: string;
  communityId: number | null;
  submissionId: number | null;
  reportId: number | null;
  fromValue: string | null;
  toValue: string | null;
  reasonCode: string | null;
  actorKind: string;
  actorId: number | null;
  actorRole: string | null;
  permission: string | null;
  chainSeq: number | null;
  chainVersion: number | null;
  prevHash: Buffer | null;
  rowHash: Buffer | null;
}

const optionalNumber = (value: string | null): number | null =>
  value === null ? null : Number(value);

/** The audit trail (permission audit.read), pseudonymous, at most 200 rows; each read is logged. */
export async function readAuditEvents(
  pool: Pool,
  session: ModerationSession,
  options: { afterId?: number; limit?: number } = {},
): Promise<ServiceResult<AuditEvent[]>> {
  const hash = sessionCheck(session);
  if (!hash.ok) return hash;
  try {
    const result = await pool.query<Record<string, never>>(
      "SELECT * FROM moderation_audit_events($1, $2, $3)",
      [hash.value, options.afterId ?? 0, options.limit ?? 100],
    );
    return success(
      result.rows.map((raw) => {
        const row = raw as unknown as Record<string, string | number | Date | Buffer | null>;
        return {
          id: Number(row.out_id),
          createdAt: row.out_created_at as Date,
          action: row.out_action as string,
          communityId: optionalNumber(row.out_community_id as string | null),
          submissionId: optionalNumber(row.out_submission_id as string | null),
          reportId: optionalNumber(row.out_report_id as string | null),
          fromValue: row.out_from_value as string | null,
          toValue: row.out_to_value as string | null,
          reasonCode: row.out_reason_code as string | null,
          actorKind: row.out_actor_kind as string,
          actorId: optionalNumber(row.out_actor_id as string | null),
          actorRole: row.out_actor_role as string | null,
          permission: row.out_permission as string | null,
          chainSeq: optionalNumber(row.out_chain_seq as string | null),
          chainVersion: row.out_chain_version as number | null,
          prevHash: row.out_prev_hash as Buffer | null,
          rowHash: row.out_row_hash as Buffer | null,
        };
      }),
    );
  } catch (error) {
    return translate(error);
  }
}
