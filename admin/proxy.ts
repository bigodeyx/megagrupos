import { NextResponse, type NextRequest } from "next/server";
import { readAdminConfig } from "./lib/config";
import { allowsUnsafeEval, applyStaticHeaders, buildCsp, newNonce } from "./lib/headers";
import { guardRequest } from "./lib/request-guard";
import { routeGate } from "./lib/route-gate";

/**
 * Runs before every request of the administrative application (the Next.js "proxy"). In order:
 * 1. the area must be enabled and correctly configured, else 404 (no database, no verifier);
 * 2. the request must be for the configured host/scheme, and mutations must come from the same
 *    origin, else 404/403 (docs/STAGE-5-S5-PROPOSAL.md, 8.4);
 * 3. the optimistic route gate (the real checks live in admin/lib/data);
 * 4. a fresh CSP nonce, and the security headers, on EVERY response, including these refusals.
 */
function finish(response: NextResponse, csp: string): NextResponse {
  applyStaticHeaders(response.headers);
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

function plain(status: number, csp: string): NextResponse {
  const response = new NextResponse(status === 404 ? "Not Found" : "Forbidden", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
  return finish(response, csp);
}

export function proxy(request: NextRequest): NextResponse {
  const nonce = newNonce();
  const { pathname } = request.nextUrl;

  const result = readAdminConfig(process.env);
  // Strict unless the area is enabled for local development (disabled or invalid: always strict).
  const csp = buildCsp(
    nonce,
    result.state === "enabled" && allowsUnsafeEval(process.env.NODE_ENV, result.config.environment),
  );
  if (result.state !== "enabled") {
    // The one deliberate exception to "everything is 404 when disabled": a crawler that asks for
    // robots.txt is told to stay away (it is also noindex everywhere else).
    if (pathname === "/robots.txt") return finish(robots(), csp);
    return plain(404, csp);
  }
  const { config } = result;

  const decision = guardRequest(config, request.method, request.headers);
  if (decision.action === "not-found") return plain(404, csp);
  if (decision.action === "forbidden") return plain(403, csp);

  if (routeGate(pathname, config.environment) === "deny") return plain(404, csp);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  return finish(NextResponse.next({ request: { headers: requestHeaders } }), csp);
}

function robots(): NextResponse {
  return new NextResponse("User-Agent: *\nDisallow: /\n", {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

export const config = { matcher: "/:path*" };
