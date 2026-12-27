// Access control of the section. The method of age assurance lives in age.ts.
import { cookies, headers } from "next/headers";
import { notFound } from "next/navigation";
import { getSiteUrl } from "../site.ts";
import {
  acceptableForProduction,
  ageProvider,
  isAgeTokenValid,
  issueAgeToken,
  openPending,
  sealPending,
  type AgeAssuranceProvider,
} from "./age.ts";
import { ADULT_PATH, isAdultSectionEnabled, isProductionRequest } from "./config.ts";
import { checkSession, createSession, diditConfig } from "./didit.ts";
import { SHOWING_DEMO } from "./records.ts";

const COOKIE = "mg_adult_gate";
const PENDING = "mg_adult_check";

// "lax", not "strict": the browser must send these after returning from the verification service.
// Server actions are protected by the Origin check of the framework.
const cookie = (maxAge: number) => ({
  maxAge,
  httpOnly: true,
  sameSite: "lax" as const,
  secure: getSiteUrl().startsWith("https://"),
  path: ADULT_PATH,
});

/**
 * Real communities are never shown behind a declaration or a sandbox, with reports that would be
 * lost, or with nobody told of a grave one.
 */
export function readyForRealRecords(env: Record<string, string | undefined> = process.env) {
  return Boolean(
    acceptableForProduction(ageProvider(env.ADULT_AGE_PROVIDER)) &&
    env.ADULT_GATE_SECRET &&
    env.ADULT_DATABASE_URL &&
    env.ADULT_ALERT_BOT_TOKEN &&
    env.ADULT_ALERT_CHAT_ID,
  );
}

/** Every page and action of the section starts here: 404 unless it is switched on. */
export async function requireAdultSection(): Promise<void> {
  const host = (await headers()).get("host");
  if (!isAdultSectionEnabled() || isProductionRequest(host)) notFound();
  if (!SHOWING_DEMO && !readyForRealRecords()) notFound();
}

export async function hasAdultAccess(): Promise<boolean> {
  await requireAdultSection();
  return isAgeTokenValid((await cookies()).get(COOKIE)?.value, ageProvider());
}

async function grant(provider: AgeAssuranceProvider): Promise<void> {
  (await cookies()).set(COOKIE, issueAgeToken(provider), cookie(provider.ttlSeconds));
}

/** For providers that check a form: sets the cookie only when they accept what was sent. */
export async function grantAdultAccess(input: Record<string, string>): Promise<boolean> {
  const provider = ageProvider();
  if (!(await provider.verify?.(input))) return false;
  await grant(provider);
  return true;
}

/** Opens a verification session and returns the page of the service to send the visitor to. */
export async function startAgeCheck(next: string): Promise<string> {
  const nonce = crypto.randomUUID();
  const callback = new URL(`${ADULT_PATH}/idade/retorno`, getSiteUrl()).href;
  const { sessionId, url } = await createSession(diditConfig(), nonce, callback);
  (await cookies()).set(PENDING, sealPending({ sessionId, nonce, next }), cookie(30 * 60));
  return url;
}

/** On return. The session comes from our own signed cookie, never from the address. */
export async function finishAgeCheck(): Promise<{ passed: boolean; next: string }> {
  const jar = await cookies();
  const pending = openPending(jar.get(PENDING)?.value);
  const provider = ageProvider();
  if (!pending || provider.verify) return { passed: false, next: ADULT_PATH };
  const passed = await checkSession(diditConfig(), pending.sessionId, pending.nonce);
  jar.set(PENDING, "", cookie(0));
  if (passed) await grant(provider);
  return { passed, next: pending.next };
}

export async function revokeAdultAccess(): Promise<void> {
  (await cookies()).set(COOKIE, "", cookie(0));
}
