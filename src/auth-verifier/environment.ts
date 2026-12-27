/**
 * Environment isolation of the verifier process (docs/STAGE-5-S5-VERIFIER-HARDENING.md, 3.2).
 *
 * The verifier holds the authentication secrets, so it refuses to start next to anything that
 * belongs to another process: the operator, the administrative application, the anchor processes or
 * the public site.
 * Pure: it reads only what it is given, and its results and messages carry variable NAMES only,
 * never a value.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** Variables of other processes, matched by exact name. */
export const VERIFIER_FORBIDDEN_VARIABLES = [
  // Database logins of the owner, the public site, the administrator and the admin application.
  "DATABASE_URL",
  "DATABASE_URL_APP",
  "DATABASE_ADMIN_URL",
  "DATABASE_URL_APP_ADMIN",
  // Database login of the chain anchor exporter.
  "DATABASE_URL_ANCHOR",
  // Proof tokens of the operator.
  "AUTH_OPERATOR_TOKEN",
  "AUTH_COUNTERSIGN_TOKEN",
  "AUTH_EMERGENCY_TOKEN",
  // Public site switches.
  "SITE_INDEXING_ENABLED",
  "ADULT_SECTION_ENABLED",
  "ADULT_GATE_SECRET",
  "ADULT_DATABASE_URL",
  "ADULT_MODERATOR_DATABASE_URL",
  "ADULT_ADMIN_DATABASE_URL",
  "ADULT_DIDIT_API_KEY",
  "ADULT_BACKUP_PASSPHRASE",
  "ADULT_ALERT_BOT_TOKEN",
  "ADULT_INDEXING_ENABLED",
] as const;

/** Whole families: the administrative application, the anchor processes (sinks and signing keys) and
 * everything published to the browser. */
export const VERIFIER_FORBIDDEN_PREFIXES = ["ADMIN_", "ANCHOR_", "NEXT_PUBLIC_"] as const;

const EXACT: ReadonlySet<string> = new Set(VERIFIER_FORBIDDEN_VARIABLES);

/**
 * Sorted names of the forbidden variables that are set. An empty value counts as unset, as the
 * verifier always treated it. Names are compared in upper case because Windows ignores case.
 */
export function forbiddenForVerifier(env: Env): string[] {
  return Object.keys(env)
    .filter((name) => {
      if (env[name] === undefined || env[name] === "") return false;
      const upper = name.toUpperCase();
      return EXACT.has(upper) || VERIFIER_FORBIDDEN_PREFIXES.some((p) => upper.startsWith(p));
    })
    .sort();
}

/**
 * The channel secret is shared with another process; the TOTP key must never leave this one.
 * Compares the decoded bytes, so two spellings of the same hexadecimal value are still equal.
 */
export function assertDistinctSecrets(totpKey: Buffer, channelSecret: Buffer): void {
  if (totpKey.equals(channelSecret)) {
    throw new Error("AUTH_CHANNEL_SECRET and AUTH_TOTP_KEY must differ");
  }
}
