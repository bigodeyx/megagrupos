import { createHmac } from "node:crypto";
import { Pool } from "pg";
import type { SubmissionConfig } from "./config.ts";
import type { Submission } from "./input.ts";

export type SubmitOutcome = "received" | "rate_limited" | "queue_full";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Server-side check of the anti-bot token. Any doubt or outage refuses. */
export async function verifyTurnstile(
  secretKey: string,
  token: string,
  request: typeof fetch = fetch,
): Promise<boolean> {
  if (!token || token.length > 2048) return false;
  try {
    const response = await request(VERIFY_URL, {
      method: "POST",
      body: new URLSearchParams({ secret: secretKey, response: token }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return false;
    return ((await response.json()) as { success?: unknown }).success === true;
  } catch {
    return false;
  }
}

/** The address itself is never stored: only its keyed hash, for one day. */
export function hashAddress(secret: string, forwardedFor: string | null): Buffer {
  // The last hop is the one added by our own proxy; earlier ones are chosen by the client.
  const address = forwardedFor?.split(",").at(-1)?.trim() || "unknown";
  return createHmac("sha256", secret).update(address).digest();
}

let pool: Pool | undefined;

export async function saveSubmission(
  config: SubmissionConfig,
  input: Submission,
  ipHash: Buffer,
): Promise<SubmitOutcome> {
  pool ??= new Pool({
    connectionString: config.databaseUrl,
    max: 3,
    connectionTimeoutMillis: 5_000,
  }).on("error", () => console.error("submission database connection error"));
  const result = await pool.query<{ outcome: SubmitOutcome }>(
    "SELECT public_submit_community($1,$2,$3,$4,$5,$6,$7,$8,$9) AS outcome",
    [
      input.type,
      input.title,
      input.description,
      input.rawUrl,
      input.username,
      input.url,
      input.category,
      input.contact,
      ipHash,
    ],
  );
  return (result.rows[0] as { outcome: SubmitOutcome }).outcome;
}
