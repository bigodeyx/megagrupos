// Age assurance behind one interface, so that the method the law requires can be plugged in without
// touching the pages. The only provider is a self-declaration, unfit for the public site.
// The token keeps the outcome and its expiry, never a document, a birth date or an identifier.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type Assurance = "declared" | "verified";

export interface AgeAssuranceProvider {
  id: string;
  /** What a successful check proves. Only "verified" may ever open the section to the public. */
  assurance: Assurance;
  /** How long one check is worth. */
  ttlSeconds: number;
  /** Checks what came back from the provider (a form or a signed callback). */
  verify(input: Record<string, string>): Promise<boolean>;
}

const selfDeclaration: AgeAssuranceProvider = {
  id: "declaration",
  assurance: "declared",
  ttlSeconds: 2 * 60 * 60,
  verify: async (input) => input.declared === "18",
};

const PROVIDERS: Record<string, AgeAssuranceProvider> = { declaration: selfDeclaration };

/** An unknown name is an error: a typing mistake must not fall back to the weakest method. */
export function ageProvider(name = process.env.ADULT_AGE_PROVIDER): AgeAssuranceProvider {
  const wanted = name || selfDeclaration.id;
  if (!Object.hasOwn(PROVIDERS, wanted)) throw new Error(`Unknown ADULT_AGE_PROVIDER: ${wanted}`);
  return PROVIDERS[wanted]!;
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
