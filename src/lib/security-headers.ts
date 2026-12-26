/**
 * Headers of the public site. Pages are static, so there is no per-request nonce: inline scripts of
 * the framework are allowed, but nothing may be loaded from or sent to another origin.
 */
export function securityHeaders(options: {
  indexing: boolean;
  https: boolean;
  development: boolean;
  /** Only when the public form is on: its anti-bot widget comes from Cloudflare. */
  turnstile?: boolean;
}) {
  const widget = options.turnstile ? " https://challenges.cloudflare.com" : "";
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${options.development ? " 'unsafe-eval'" : ""}${widget}`,
    ...(widget ? [`frame-src${widget}`] : []),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(options.https ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
  return [
    { key: "Content-Security-Policy", value: csp },
    ...(options.https ? [{ key: "Strict-Transport-Security", value: "max-age=31536000" }] : []),
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
    // Non-public environments are never indexable, even for non-HTML responses.
    ...(options.indexing ? [] : [{ key: "X-Robots-Tag", value: "noindex, nofollow" }]),
  ];
}
