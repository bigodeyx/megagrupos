type Env = Record<string, string | undefined>;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export class DatabaseConfigError extends Error {
  override name = "DatabaseConfigError";
}

/** Loads .env.local into process.env when it exists. Existing variables win. */
export function loadLocalEnv(path = ".env.local"): void {
  try {
    process.loadEnvFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Returns the validated database URL. Error messages never echo the raw value,
 * because it contains the password.
 *
 * Remote hosts are refused unless DATABASE_ALLOW_REMOTE is exactly "true", so tests and
 * migrations cannot be pointed at a hosted database by mistake.
 */
export function getDatabaseUrl(env: Env = process.env): URL {
  const raw = env.DATABASE_URL?.trim();
  if (!raw) {
    throw new DatabaseConfigError("DATABASE_URL is not set. Copy .env.example to .env.local.");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DatabaseConfigError("DATABASE_URL is not a valid URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new DatabaseConfigError("DATABASE_URL must use the postgres:// scheme.");
  }

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOCAL_HOSTS.has(host) && env.DATABASE_ALLOW_REMOTE !== "true") {
    throw new DatabaseConfigError(
      `Refusing non-local database host "${host}". Only localhost is allowed by default.`,
    );
  }
  return url;
}

/**
 * True when the server's listen_addresses only contains loopback names, which is the expected
 * configuration for the local development database.
 */
export function isLocalOnlyListenAddresses(value: string): boolean {
  const entries = value
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "");
  return entries.length > 0 && entries.every((entry) => LOCAL_HOSTS.has(entry));
}

export function databaseName(url: URL): string {
  return decodeURIComponent(url.pathname.slice(1));
}

/** Safe, password-free description for logs. */
export function describeDatabase(url: URL): string {
  return `${url.hostname}:${url.port || "5432"}/${databaseName(url)} as ${decodeURIComponent(url.username)}`;
}

export function withDatabaseName(url: URL, name: string): URL {
  const next = new URL(url.href);
  next.pathname = `/${encodeURIComponent(name)}`;
  return next;
}
