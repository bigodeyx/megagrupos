import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Authentication of the internal channel between the web application and the verifier. Every
 * request carries HMAC-SHA256(secret, timestamp, nonce, method, path, SHA-256(body)). A request is
 * accepted once (nonce cache) and only within 30 seconds of the verifier's clock. The secret is
 * 32 random bytes held by both sides (AUTH_CHANNEL_SECRET) and is not the database credential.
 */
export const CHANNEL_WINDOW_MS = 30_000;

export type ChannelHeaders = {
  "x-auth-timestamp": string;
  "x-auth-nonce": string;
  "x-auth-signature": string;
};

function signature(
  secret: Buffer,
  timestamp: string,
  nonce: string,
  method: string,
  path: string,
  body: Uint8Array,
): string {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret)
    .update(`${timestamp}\n${nonce}\n${method.toUpperCase()}\n${path}\n${bodyHash}`)
    .digest("hex");
}

export function signRequest(
  secret: Buffer,
  method: string,
  path: string,
  body: Uint8Array,
  nowMs = Date.now(),
  nonce = randomBytes(16).toString("hex"),
): ChannelHeaders {
  const timestamp = String(nowMs);
  return {
    "x-auth-timestamp": timestamp,
    "x-auth-nonce": nonce,
    "x-auth-signature": signature(secret, timestamp, nonce, method, path, body),
  };
}

export class NonceCache {
  private readonly seen = new Map<string, number>();

  /** True the first time a nonce is offered, false for a replay. */
  take(nonce: string, nowMs: number): boolean {
    for (const [key, expires] of this.seen) if (expires <= nowMs) this.seen.delete(key);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, nowMs + 2 * CHANNEL_WINDOW_MS);
    return true;
  }
}

export type ChannelCheck = { ok: true } | { ok: false; reason: string };

export function verifyRequest(options: {
  secret: Buffer;
  method: string;
  path: string;
  body: Uint8Array;
  headers: Record<string, string | string[] | undefined>;
  nonces: NonceCache;
  nowMs?: number;
}): ChannelCheck {
  const nowMs = options.nowMs ?? Date.now();
  const header = (name: string) => {
    const value = options.headers[name];
    return typeof value === "string" ? value : undefined;
  };
  const timestamp = header("x-auth-timestamp");
  const nonce = header("x-auth-nonce");
  const given = header("x-auth-signature");
  if (!timestamp || !nonce || !given || !/^\d{10,16}$/.test(timestamp)) {
    return { ok: false, reason: "missing" };
  }
  if (!/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(given)) {
    return { ok: false, reason: "malformed" };
  }
  if (Math.abs(nowMs - Number(timestamp)) > CHANNEL_WINDOW_MS)
    return { ok: false, reason: "stale" };
  const expected = signature(
    options.secret,
    timestamp,
    nonce,
    options.method,
    options.path,
    options.body,
  );
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(given))) {
    return { ok: false, reason: "signature" };
  }
  // The nonce is only spent by a request whose signature is valid.
  if (!options.nonces.take(nonce, nowMs)) return { ok: false, reason: "replay" };
  return { ok: true };
}
