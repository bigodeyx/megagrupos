/**
 * Configuration of the administrative application (docs/STAGE-5-S5-PROPOSAL.md, 3.4, 3.4.1, 8.4).
 *
 * Fail closed: anything that is not exactly `ADMIN_AREA_ENABLED=true` leaves the area DISABLED
 * (every route answers 404). When it is enabled, every required variable must be present and well
 * formed, and no variable that belongs to another process (the operator, the verifier, the public
 * site) may be present. Pure: it reads the object it is given, never `process.env` by itself, and it
 * never puts a secret value in a message.
 */

export const ADMIN_ENVIRONMENTS = ["local", "staging", "production"] as const;
export type AdminEnvironment = (typeof ADMIN_ENVIRONMENTS)[number];

/** Variables that belong to other processes and must never reach the administrative application. */
export const FORBIDDEN_VARIABLES = [
  "DATABASE_URL", // the operator (megagrupos_migrator)
  "DATABASE_URL_APP", // the public site
  "DATABASE_URL_AUTH_VERIFIER", // the verifier
  "DATABASE_ADMIN_URL", // cluster administration
  "AUTH_TOTP_KEY", // the verifier only
] as const;

export interface AdminConfig {
  environment: AdminEnvironment;
  /** Canonical host (with port when not the default), the only one the area answers to. */
  host: string;
  /** Scheme the browser must be using: https everywhere except `local`. */
  scheme: "http" | "https";
  channelSecret: Buffer;
  csrfSecret: Buffer;
  databaseUrl: string;
}

export type ConfigResult =
  | { state: "disabled" }
  | { state: "invalid"; problems: string[] }
  | { state: "enabled"; config: AdminConfig };

type Env = Readonly<Record<string, string | undefined>>;

const HEX_64 = /^[0-9a-f]{64}$/;
/** Loopback hosts, the only ones the local environment may use (with an optional port). */
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;

/** Names of the forbidden variables that are set (to anything, even empty). Never their values. */
export function forbiddenPresent(env: Env): string[] {
  return FORBIDDEN_VARIABLES.filter((name) => env[name] !== undefined);
}

export function isEnabled(env: Env): boolean {
  return env.ADMIN_AREA_ENABLED === "true";
}

function databaseProblem(value: string | undefined): string | null {
  if (!value) return "DATABASE_URL_APP_ADMIN is missing";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "DATABASE_URL_APP_ADMIN is not a URL";
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return "DATABASE_URL_APP_ADMIN is not a postgres URL";
  }
  if (decodeURIComponent(url.username) !== "megagrupos_app_admin") {
    return "DATABASE_URL_APP_ADMIN must log in as megagrupos_app_admin";
  }
  return null;
}

export function readAdminConfig(env: Env): ConfigResult {
  const present = forbiddenPresent(env);
  if (!isEnabled(env)) {
    // Disabled stays disabled, but a forbidden variable is still reported by the start-up check.
    return present.length > 0
      ? { state: "invalid", problems: present.map((name) => `${name} must not be set`) }
      : { state: "disabled" };
  }

  const problems: string[] = present.map((name) => `${name} must not be set`);
  const environment = ADMIN_ENVIRONMENTS.find((value) => value === env.ADMIN_ENVIRONMENT);
  if (!environment) problems.push("ADMIN_ENVIRONMENT must be local, staging or production");

  const host = env.ADMIN_HOST;
  if (
    !host ||
    host !== host.toLowerCase() ||
    !(LOOPBACK.test(host) || HOST.test(host)) ||
    host.length > 255
  ) {
    problems.push("ADMIN_HOST is missing or malformed");
  } else if (environment === "local" && !LOOPBACK.test(host)) {
    problems.push("ADMIN_HOST must be localhost, 127.0.0.1 or [::1] in the local environment");
  } else if (environment && environment !== "local" && host.includes(":")) {
    problems.push("ADMIN_HOST must not carry a port outside the local environment");
  } else if (environment === "production" && !host.startsWith("admin.")) {
    problems.push("ADMIN_HOST must be an admin.* host in production");
  } else if (environment && environment !== "local" && /^(localhost|127\.|\[)/.test(host)) {
    problems.push("ADMIN_HOST must not be a loopback host outside the local environment");
  }

  const channel = env.AUTH_CHANNEL_SECRET;
  if (!channel || !HEX_64.test(channel)) {
    problems.push("AUTH_CHANNEL_SECRET must be 64 hexadecimal characters");
  }
  const csrf = env.ADMIN_CSRF_SECRET;
  if (!csrf || !HEX_64.test(csrf)) {
    problems.push("ADMIN_CSRF_SECRET must be 64 hexadecimal characters");
  }
  if (channel && csrf && channel === csrf) {
    problems.push("AUTH_CHANNEL_SECRET and ADMIN_CSRF_SECRET must differ");
  }
  const database = databaseProblem(env.DATABASE_URL_APP_ADMIN);
  if (database) problems.push(database);

  if (problems.length > 0 || !environment || !host || !channel || !csrf) {
    return { state: "invalid", problems };
  }
  return {
    state: "enabled",
    config: {
      environment,
      host,
      scheme: environment === "local" ? "http" : "https",
      channelSecret: Buffer.from(channel, "hex"),
      csrfSecret: Buffer.from(csrf, "hex"),
      databaseUrl: env.DATABASE_URL_APP_ADMIN as string,
    },
  };
}
