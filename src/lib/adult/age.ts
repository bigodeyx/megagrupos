// Age assurance behind one interface, so that the method the law requires can be plugged in without
// touching the pages. "declaration" is for development; "didit" asks a verification service.
// The token keeps the outcome and its expiry, never a document, a birth date or an identifier.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** "test" is the sandbox of a real service: it proves nothing about the visitor. */
export type Assurance = "declared" | "test" | "verified";

export interface AgeAssuranceProvider {
  id: string;
  /** What a successful check proves. Only "verified" may ever open the section to the public. */
  assurance: Assurance;
  /** How long one check is worth. */
  ttlSeconds: number;
  /** Checks a form sent to this site. Absent when the check happens on the provider's pages. */
  verify?(input: Record<string, string>): Promise<boolean>;
}

const selfDeclaration: AgeAssuranceProvider = {
  id: "declaration",
  assurance: "declared",
  ttlSeconds: 2 * 60 * 60,
  verify: async (input) => input.declared === "18",
};

// Law 15.211/2025 asks for a check at each access; how long one is worth is for legal review.
const didit = (): AgeAssuranceProvider => ({
  id: "didit",
  assurance: process.env.ADULT_DIDIT_API_KEY?.startsWith("sk_live_") ? "verified" : "test",
  ttlSeconds: 60 * 60,
});

const PROVIDERS: Record<string, () => AgeAssuranceProvider> = {
  declaration: () => selfDeclaration,
  didit,
};

/** An unknown name is an error: a typing mistake must not fall back to the weakest method. */
export function ageProvider(name = process.env.ADULT_AGE_PROVIDER): AgeAssuranceProvider {
  const wanted = name || selfDeclaration.id;
  if (!Object.hasOwn(PROVIDERS, wanted)) throw new Error(`Unknown ADULT_AGE_PROVIDER: ${wanted}`);
  return PROVIDERS[wanted]!();
}

export const acceptableForProduction = (p: AgeAssuranceProvider) => p.assurance === "verified";

// Without a configured secret, tokens stop being valid when the process restarts.
const secret = () =>
  process.env.ADULT_GATE_SECRET ||
  ((globalThis as { adultGateKey?: string }).adultGateKey ??= randomBytes(32).toString("hex"));

const sign = (body: string) => createHmac("sha256", secret()).update(body).digest("base64url");

export function issueAgeToken(provider: AgeAssuranceProvider, now = Date.now()): string {
  const body = `${provider.id}.${Math.floor(now / 1000) + provider.ttlSeconds}`;
  return `${body}.${sign(body)}`;
}

/** True only for an unexpired token of the current provider, with our signature. */
export function isAgeTokenValid(
  token: string | undefined,
  provider: AgeAssuranceProvider,
  now = Date.now(),
): boolean {
  const [id, expires, signature, ...rest] = (token ?? "").split(".");
  if (!id || !expires || !signature || rest.length > 0) return false;
  const expected = Buffer.from(sign(`${id}.${expires}`));
  const given = Buffer.from(signature);
  return (
    given.length === expected.length &&
    timingSafeEqual(given, expected) &&
    id === provider.id &&
    Number(expires) * 1000 > now
  );
}

/** Signed, short-lived note that ties a verification session to the browser that started it. */
export function sealPending(
  value: { sessionId: string; nonce: string; next: string },
  now = Date.now(),
): string {
  const json = JSON.stringify({ ...value, until: now + 30 * 60 * 1000 });
  const body = Buffer.from(json).toString("base64url");
  return `${body}.${sign(`pending.${body}`)}`;
}

export function openPending(sealed: string | undefined, now = Date.now()) {
  const [body = "", signature = ""] = (sealed ?? "").split(".");
  const expected = Buffer.from(sign(`pending.${body}`));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const value = JSON.parse(Buffer.from(body, "base64url").toString()) as {
    sessionId: string;
    nonce: string;
    next: string;
    until: number;
  };
  return value.until > now ? value : null;
}
