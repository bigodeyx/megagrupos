/** Closed value sets shared by the schema, the CHECK constraints and the tests. */
export const COMMUNITY_TYPES = ["group", "channel"] as const;
export const COMMUNITY_STATUSES = [
  "pending",
  "published",
  "rejected",
  "archived",
  "suspended",
] as const;
export const AGE_RATINGS = ["general", "adult"] as const;
export const INDEX_POLICIES = ["default", "noindex"] as const;
export const VERIFICATION_STATUSES = ["unknown", "active", "invalid"] as const;
export const CATEGORY_STATUSES = ["draft", "published", "hidden"] as const;

/** Regular (non-collectible) Telegram username, stored lowercase. See docs section 13.6. */
export const TELEGRAM_USERNAME_PATTERN = "^[a-z0-9_]{5,32}$";
export const TELEGRAM_URL_PREFIX = "https://t.me/";

export function sqlList(values: readonly string[]): string {
  return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
}
