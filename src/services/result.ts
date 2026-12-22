/**
 * Typed outcomes of the internal services. Expected business outcomes are returned as values
 * (`{ ok: false, error }`); unexpected infrastructure failures are thrown unchanged.
 */
import type { Actor as AuthorizedActor } from "../auth/actor-type.ts";

export type ServiceErrorCode =
  // input
  | "invalid_url"
  | "validation_failed"
  | "too_many_categories"
  | "category_not_found"
  | "category_scope_mismatch"
  | "primary_category_required"
  // submissions
  | "duplicate_pending"
  | "already_listed"
  | "submission_not_found"
  | "already_decided"
  | "adult_not_allowed"
  | "slug_exhausted"
  // human moderation (S4, 0010): decided by the database
  | "forbidden"
  | "adult_not_supported"
  | "invalid_categories"
  // human moderation of the catalog and of reports (S4, 0011): decided by the database
  | "synthetic_community"
  | "age_not_confirmed"
  | "verification_invalid"
  | "serious_report_open"
  | "serious_report"
  | "categories_changed"
  | "isolation_required"
  | "busy"
  // two-person decisions and serious reports (S4, 0012): decided by the database
  | "approval_not_found"
  | "approval_not_open"
  | "same_person"
  | "first_approver_not_enabled"
  | "state_changed"
  | "already_confirmed"
  | "report_not_eligible"
  | "approval_already_open"
  | "second_approval_required"
  | "legal_review_insufficient"
  | "preservation_in_force"
  // reports
  | "community_not_found"
  | "report_not_found"
  | "invalid_transition"
  | "community_not_published"
  // verification
  | "format_check_cannot_confirm"
  | "checked_at_in_future";

export interface ServiceError {
  code: ServiceErrorCode;
  /** Short technical text for logs and tests; never shown to the public. */
  message: string;
  /** Extra, non-sensitive context: a field name or the URL error code. */
  detail?: string;
}

export type ServiceResult<T> = { ok: true; value: T } | { ok: false; error: ServiceError };

export const success = <T>(value: T): ServiceResult<T> => ({ ok: true, value });

export function serviceError(
  code: ServiceErrorCode,
  message: string,
  detail?: string,
): ServiceError {
  return detail === undefined ? { code, message } : { code, message, detail };
}

export function failure<T = never>(
  code: ServiceErrorCode,
  message: string,
  detail?: string,
): ServiceResult<T> {
  return { ok: false, error: serviceError(code, message, detail) };
}

/**
 * Who performs an action: an opaque, authorized Actor (only `src/auth/authorize.ts` can create one,
 * after the database says yes) or `null`, the explicit STRUCTURAL actor of tests and synthetic data.
 * In S3 no permission is enabled, so no real Actor exists and no decision is attributed to anyone;
 * S4 makes the database refuse human decisions without a validated actor, and `null` stops compiling
 * for them (decision D10).
 */
export type Actor = AuthorizedActor | null;
