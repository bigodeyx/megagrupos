/**
 * The public form is OFF unless everything it needs is present and well formed (fail closed).
 * Error values never include a setting, because two of them are secrets.
 */
export interface SubmissionConfig {
  databaseUrl: string;
  siteKey: string;
  secretKey: string;
  ipSecret: string;
}

export function readSubmissionConfig(
  env: Record<string, string | undefined> = process.env,
): SubmissionConfig | null {
  if (env.SUBMISSIONS_ENABLED !== "true") return null;
  const databaseUrl = env.SUBMISSIONS_DATABASE_URL?.trim() ?? "";
  const siteKey = env.TURNSTILE_SITE_KEY?.trim() ?? "";
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim() ?? "";
  const ipSecret = env.SUBMISSIONS_IP_SECRET?.trim() ?? "";
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) return null;
  if (!siteKey || !secretKey || ipSecret.length < 32) return null;
  return { databaseUrl, siteKey, secretKey, ipSecret };
}
