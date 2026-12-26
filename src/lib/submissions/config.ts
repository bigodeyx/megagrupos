import { getSiteUrl } from "../site.ts";

/**
 * The public form is OFF unless everything it needs is present and well formed (fail closed).
 * Error values never include a setting, because some of them are secrets.
 */
export interface SubmissionConfig {
  databaseUrl: string;
  siteKey: string;
  secretKey: string;
  ipSecret: string;
  /** How many trusted proxies append to x-forwarded-for. Set only after checking the host. */
  proxyHops: number;
  /** The anti-bot token must have been issued for this host. */
  hostname: string;
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A remote database must use TLS with certificate and host name checks. */
function safeDatabaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return false;
    if (LOCAL.has(url.hostname)) return true;
    return url.searchParams.get("sslmode") === "verify-full";
  } catch {
    return false;
  }
}

export function readSubmissionConfig(
  env: Record<string, string | undefined> = process.env,
): SubmissionConfig | null {
  if (env.SUBMISSIONS_ENABLED !== "true") return null;
  const databaseUrl = env.SUBMISSIONS_DATABASE_URL?.trim() ?? "";
  const siteKey = env.TURNSTILE_SITE_KEY?.trim() ?? "";
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim() ?? "";
  const ipSecret = env.SUBMISSIONS_IP_SECRET?.trim() ?? "";
  const hops = env.SUBMISSIONS_TRUSTED_PROXY_HOPS?.trim() ?? "";
  if (!safeDatabaseUrl(databaseUrl) || !/^[1-3]$/.test(hops)) return null;
  if (!siteKey || !secretKey || ipSecret.length < 32) return null;
  const hostname = new URL(getSiteUrl(env)).hostname;
  return { databaseUrl, siteKey, secretKey, ipSecret, proxyHops: Number(hops), hostname };
}
