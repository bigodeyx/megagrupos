/**
 * Typed outcomes of the internal services. Expected business outcomes are returned as values
 * (`{ ok: false, error }`); unexpected infrastructure failures are thrown unchanged.
 */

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
 * Who performs an action. Always `null` until authentication, RBAC and a trustworthy identity
 * exist (pending item P2): no real moderation decision can be attributed to anyone yet.
 */
export type Actor = null;
