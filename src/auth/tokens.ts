import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Tokens, challenges and recovery codes. A token is random (256 bits) and only its SHA-256 hash
 * ever reaches the database. Nothing here is logged or persisted.
 */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Anything that is not a plausible token is refused before it is hashed or queried. */
export function isTokenShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function newChallenge(): Buffer {
  return randomBytes(32);
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, no 0/O/1/I

/** 26 symbols of 5 bits: 130 bits of entropy, shown as groups of five. */
export function generateRecoveryCode(): string {
  const bytes = randomBytes(26);
  let code = "";
  for (const byte of bytes) code += CODE_ALPHABET[byte & 31];
  return code.match(/.{1,5}/g)!.join("-");
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashRecoveryCode(code: string): Buffer {
  return createHash("sha256").update(normalizeRecoveryCode(code), "utf8").digest();
}

export function generateRecoveryCodes(count = 10): { codes: string[]; hashes: Buffer[] } {
  const codes = Array.from({ length: count }, () => generateRecoveryCode());
  return { codes, hashes: codes.map(hashRecoveryCode) };
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
