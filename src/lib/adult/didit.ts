// Age verification by Didit (docs.didit.me): a session is created on the server, the person is
// checked on Didit's pages, and the decision is read back with the private key. The query string of
// the return is never trusted. Images and documents never reach this site.
const API = "https://verification.didit.me";
/** The only address the visitor may be sent to; also allowed in the Content-Security-Policy. */
export const DIDIT_PAGE = "https://verify.didit.me";

/** Facial estimation errs by a few years, so it only counts from this age; below it, a document. */
const DEFAULT_ESTIMATE_MIN = 25;

export interface DiditConfig {
  apiKey: string;
  workflowId: string;
  estimateMin: number;
}

export function diditConfig(env: Record<string, string | undefined> = process.env): DiditConfig {
  const apiKey = env.ADULT_DIDIT_API_KEY ?? "";
  const workflowId = env.ADULT_DIDIT_WORKFLOW_ID ?? "";
  if (!apiKey || !workflowId) {
    throw new Error("ADULT_DIDIT_API_KEY and ADULT_DIDIT_WORKFLOW_ID are required.");
  }
  const estimateMin = Number(env.ADULT_AGE_ESTIMATE_MIN || DEFAULT_ESTIMATE_MIN);
  if (!(estimateMin >= 18)) throw new Error("ADULT_AGE_ESTIMATE_MIN cannot be under 18.");
  return { apiKey, workflowId, estimateMin };
}

async function call(config: DiditConfig, path: string, init: RequestInit, send: typeof fetch) {
  const response = await send(`${API}${path}`, {
    ...init,
    headers: { "x-api-key": config.apiKey, "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    cache: "no-store",
  });
  // The body may echo personal data: only the status is ever reported.
  if (!response.ok) throw new Error(`Age verification service answered ${response.status}.`);
  return (await response.json()) as Record<string, unknown>;
}

export async function createSession(
  config: DiditConfig,
  nonce: string,
  callback: string,
  send: typeof fetch = fetch,
): Promise<{ sessionId: string; url: string }> {
  const body = JSON.stringify({
    workflow_id: config.workflowId,
    vendor_data: nonce,
    callback,
    language: "pt",
  });
  const answer = await call(config, "/v3/session/", { method: "POST", body }, send);
  const { session_id: sessionId, url } = answer;
  if (
    typeof sessionId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(sessionId) ||
    typeof url !== "string" ||
    !url.startsWith(`${DIDIT_PAGE}/`)
  ) {
    throw new Error("Unexpected answer from the age verification service.");
  }
  return { sessionId, url };
}

const items = (value: unknown) =>
  Array.isArray(value) ? (value as Record<string, unknown>[]) : [];

function ageOn(birth: unknown, now: number): number | null {
  if (typeof birth !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(birth)) return null;
  const born = new Date(`${birth.slice(0, 10)}T00:00:00Z`);
  const today = new Date(now);
  const before =
    today.getUTCMonth() < born.getUTCMonth() ||
    (today.getUTCMonth() === born.getUTCMonth() && today.getUTCDate() < born.getUTCDate());
  return today.getUTCFullYear() - born.getUTCFullYear() - (before ? 1 : 0);
}

/**
 * Accepts only an approved session of this workflow and browser that also carries its own proof of
 * age, so a workflow configured without an age check lets nobody in. A document wins over an
 * estimate: a birth date under 18 is refused whatever the face looks like.
 */
export function isOfAge(
  decision: Record<string, unknown>,
  config: DiditConfig,
  nonce: string,
  now = Date.now(),
): boolean {
  if (String(decision.status).toLowerCase() !== "approved") return false;
  if (decision.workflow_id !== config.workflowId || decision.vendor_data !== nonce) return false;
  const documented = items(decision.id_verifications)
    .map((check) => ageOn(check.date_of_birth, now))
    .filter((age) => age !== null);
  if (documented.length > 0) return documented.every((age) => age >= 18);
  const estimates = items(decision.liveness_checks)
    .map((check) => check.age_estimation)
    .filter((age) => typeof age === "number");
  return estimates.length > 0 && estimates.every((age) => age >= config.estimateMin);
}

/**
 * Reads the decision and then asks Didit to erase the session, images included: the law lets us keep
 * only the outcome. A failed erasure is reported and does not change the outcome.
 */
export async function checkSession(
  config: DiditConfig,
  sessionId: string,
  nonce: string,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const path = `/v3/session/${encodeURIComponent(sessionId)}`;
  const decision = await call(config, `${path}/decision/`, { method: "GET" }, send);
  const passed = isOfAge(decision, config, nonce);
  if (["approved", "declined"].includes(String(decision.status).toLowerCase())) {
    try {
      const response = await send(`${API}${path}/delete/`, {
        method: "DELETE",
        headers: { "x-api-key": config.apiKey, "content-type": "application/json" },
        body: JSON.stringify({ deletion_instruction: "privacy_erasure" }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) console.error(`Age session not erased: status ${response.status}.`);
    } catch {
      console.error("Age session not erased: request failed.");
    }
  }
  return passed;
}
