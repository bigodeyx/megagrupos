/**
 * Decides, from request headers alone, whether a request may proceed at all (docs/STAGE-5-S5-PROPOSAL.md,
 * 8.4 "proxy reverso com cabeçalhos de origem inconsistentes", 4.4 CSRF). Pure and exhaustive tests
 * live in tests/unit/admin-request-guard.test.ts.
 *
 * The Next.js proxy cannot see the peer address, so a list of trusted reverse proxies cannot be
 * enforced here; the rule is stricter instead: forwarded headers may only CONFIRM what the request
 * already says, never change it. Any disagreement is a refusal.
 */
import type { AdminConfig } from "./config";

export type GuardDecision =
  | { action: "allow" }
  | { action: "not-found"; reason: string }
  | { action: "forbidden"; reason: string };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function single(headers: Headers, name: string): string | null | "ambiguous" {
  const value = headers.get(name);
  if (value === null) return null;
  if (value.includes(",") || value.trim() !== value || value === "") return "ambiguous";
  return value;
}

export function guardRequest(
  config: Pick<AdminConfig, "host" | "scheme">,
  method: string,
  headers: Headers,
): GuardDecision {
  const host = single(headers, "host");
  if (host === null || host === "ambiguous" || host.toLowerCase() !== config.host) {
    return { action: "not-found", reason: "host" };
  }
  const forwardedHost = single(headers, "x-forwarded-host");
  if (forwardedHost === "ambiguous") return { action: "not-found", reason: "forwarded-host" };
  if (forwardedHost !== null && forwardedHost.toLowerCase() !== config.host) {
    return { action: "not-found", reason: "forwarded-host" };
  }
  const forwardedProto = single(headers, "x-forwarded-proto");
  if (forwardedProto === "ambiguous") return { action: "not-found", reason: "forwarded-proto" };
  if (forwardedProto !== null && forwardedProto !== config.scheme) {
    return { action: "not-found", reason: "forwarded-proto" };
  }
  // Outside local development the browser must be on https; a proxy that terminates TLS must say so.
  if (config.scheme === "https" && forwardedProto !== "https") {
    return { action: "not-found", reason: "scheme" };
  }

  if (!SAFE_METHODS.has(method.toUpperCase())) {
    const origin = single(headers, "origin");
    if (
      origin === null ||
      origin === "ambiguous" ||
      origin !== `${config.scheme}://${config.host}`
    ) {
      return { action: "forbidden", reason: "origin" };
    }
    const site = single(headers, "sec-fetch-site");
    if (site === "ambiguous" || (site !== null && site !== "same-origin")) {
      return { action: "forbidden", reason: "fetch-site" };
    }
  }
  return { action: "allow" };
}
