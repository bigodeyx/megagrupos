/**
 * Security headers of the administrative application (docs/STAGE-5-S5-PROPOSAL.md, 8.1; owner
 * decision D42). One source, used by next.config.ts (static baseline, covers assets) and by the
 * proxy (adds the per-request CSP nonce and covers everything it answers itself).
 */

/** Never cache administrative data, never index, never frame, never leak the referrer. */
export const STATIC_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"], // no preload (D42)
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "no-referrer"],
  [
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), " +
      "publickey-credentials-get=(self), publickey-credentials-create=(self)",
  ],
  ["Cross-Origin-Opener-Policy", "same-origin"],
  ["Cross-Origin-Resource-Policy", "same-origin"],
  ["Cache-Control", "no-store, max-age=0"],
  ["X-Robots-Tag", "noindex, nofollow, noarchive"], // unconditional: ignores SITE_INDEXING_ENABLED
];

/**
 * `'unsafe-eval'` is for the Next.js development server only (React refresh), and ONLY on a developer's
 * machine: NODE_ENV=development AND ADMIN_ENVIRONMENT=local. Staging and production are strict whatever
 * NODE_ENV says; a missing or unknown environment is strict too.
 */
export function allowsUnsafeEval(
  nodeEnv: string | undefined,
  adminEnvironment: string | undefined,
): boolean {
  return nodeEnv === "development" && adminEnvironment === "local";
}

/** Strict CSP with a nonce. `'unsafe-eval'` exists only for the development server (React refresh). */
export function buildCsp(nonce: string, development = false): string {
  return [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join("; ");
}

/** 128 random bits, base64. Web Crypto only, so it works wherever the proxy runs. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

export function applyStaticHeaders(headers: Headers): void {
  for (const [name, value] of STATIC_HEADERS) headers.set(name, value);
}
