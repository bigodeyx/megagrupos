const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** The widget is rendered with this action; a token made for anything else is refused. */
export const TURNSTILE_ACTION = "submit_community";

/**
 * Server-side check of the anti-bot token. Cloudflare accepts a token only once. Any doubt, wrong
 * host, wrong action or outage refuses.
 */
export async function verifyTurnstile(
  check: { secretKey: string; token: string; hostname: string; address: string },
  request: typeof fetch = fetch,
): Promise<boolean> {
  if (!check.token || check.token.length > 2048) return false;
  try {
    const response = await request(VERIFY_URL, {
      method: "POST",
      body: new URLSearchParams({
        secret: check.secretKey,
        response: check.token,
        remoteip: check.address,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return false;
    const answer = (await response.json()) as {
      success?: unknown;
      hostname?: unknown;
      action?: unknown;
    };
    return (
      answer.success === true &&
      answer.hostname === check.hostname &&
      answer.action === TURNSTILE_ACTION
    );
  } catch {
    return false;
  }
}
