import { failure, type ServiceResult } from "./result.ts";

export const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Z]{2})?$/;
export const CONTACT_PATTERN = /^[^@\s]+@[^@\s]+$/;

const invalid = (field: string, message: string): ServiceResult<never> =>
  failure("validation_failed", message, field);

export function requiredText(field: string, value: unknown, max: number): ServiceResult<string> {
  if (typeof value !== "string") return invalid(field, `${field} must be text`);
  const text = value.trim();
  if (text.length < 1 || text.length > max) {
    return invalid(field, `${field} must have 1 to ${max} characters`);
  }
  return { ok: true, value: text };
}

export function optionalText(
  field: string,
  value: unknown,
  max: number,
): ServiceResult<string | null> {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return invalid(field, `${field} must be text`);
  const text = value.trim();
  if (text === "") return { ok: true, value: null };
  if (text.length > max) return invalid(field, `${field} must have at most ${max} characters`);
  return { ok: true, value: text };
}

export function optionalContact(field: string, value: unknown): ServiceResult<string | null> {
  const text = optionalText(field, value, 254);
  if (!text.ok || text.value === null) return text;
  if (text.value.length < 3 || !CONTACT_PATTERN.test(text.value)) {
    return invalid(field, `${field} must be an e-mail address`);
  }
  return text;
}

export function oneOf<T extends string>(
  field: string,
  value: unknown,
  allowed: readonly T[],
): ServiceResult<T> {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) {
    return { ok: true, value: value as T };
  }
  return invalid(field, `${field} must be one of: ${allowed.join(", ")}`);
}

export function positiveId(field: string, value: unknown): ServiceResult<number> {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return { ok: true, value };
  }
  return invalid(field, `${field} must be a positive integer`);
}

export function language(value: unknown): ServiceResult<string> {
  if (value === undefined) return { ok: true, value: "pt-BR" };
  if (typeof value === "string" && LANGUAGE_PATTERN.test(value)) return { ok: true, value };
  return invalid("language", "language must look like pt-BR");
}
