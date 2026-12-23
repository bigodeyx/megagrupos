/**
 * The OPTIMISTIC gate of the proxy (docs/STAGE-5-S5-PROPOSAL.md, 4.3): a cheap check that runs before
 * rendering. It is never the only defence: every page, route and action still calls the data access
 * layer (admin/lib/data), which asks the database. In S5.0 there is no login and no administrative
 * page, so the only paths that pass are the explicit allow-list below.
 */

/** Paths that are public by design: no data, no session. Keep in sync with tests/unit/admin-routes.test.ts. */
export const OPEN_PATHS = ["/saude", "/robots.txt"] as const;

/** Paths that exist only outside production, to prove the CSP and the nonce end to end. */
export const NON_PRODUCTION_PATHS = ["/sonda"] as const;

export type Gate = "open" | "deny";

export function routeGate(pathname: string, environment: "local" | "staging" | "production"): Gate {
  if ((OPEN_PATHS as readonly string[]).includes(pathname)) return "open";
  if (
    environment !== "production" &&
    (NON_PRODUCTION_PATHS as readonly string[]).includes(pathname)
  ) {
    return "open";
  }
  // `/_next/static/**` (the assets of the open pages) is served by Next.js itself.
  if (pathname.startsWith("/_next/static/")) return "open";
  return "deny";
}

/** Session cookie name: `__Host-` needs https, so only the local environment uses the plain name. */
export function sessionCookieName(environment: "local" | "staging" | "production"): string {
  return environment === "local" ? "mg_admin_local" : "__Host-mg_admin";
}

/** Same shape the database layer accepts (src/auth/tokens.ts isTokenShape); a unit test keeps them equal. */
export function isTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}
