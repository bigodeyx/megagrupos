import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  NonceCache,
  CHANNEL_WINDOW_MS,
  signRequest,
  verifyRequest,
} from "../../src/auth/channel.ts";
import { openSecret, parseKey, sealSecret } from "../../src/auth/secret-box.ts";
import {
  generateRecoveryCode,
  generateRecoveryCodes,
  generateToken,
  hashRecoveryCode,
  hashToken,
  isTokenShape,
  normalizeRecoveryCode,
} from "../../src/auth/tokens.ts";
import { base32Encode, stepAt, totpCodeAt, verifyTotp } from "../../src/auth/totp.ts";

describe("tokens", () => {
  it("are 256-bit, unique, well shaped, and only their hash is derived", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).not.toBe(b);
    expect(isTokenShape(a)).toBe(true);
    expect(hashToken(a)).toHaveLength(32);
    expect(hashToken(a).equals(hashToken(a))).toBe(true);
    expect(hashToken(a).equals(hashToken(b))).toBe(false);
    for (const bad of ["", "short", `${a}x`, 42, null, undefined, `${a.slice(0, 42)}!`]) {
      expect(isTokenShape(bad)).toBe(false);
    }
  });

  it("recovery codes carry 130 bits, are normalized and hashed independently of formatting", () => {
    const code = generateRecoveryCode();
    expect(normalizeRecoveryCode(code)).toHaveLength(26);
    expect(
      hashRecoveryCode(code).equals(hashRecoveryCode(code.toLowerCase().replaceAll("-", " "))),
    ).toBe(true);
    const { codes, hashes } = generateRecoveryCodes(10);
    expect(new Set(codes).size).toBe(10);
    expect(new Set(hashes.map((h) => h.toString("hex"))).size).toBe(10);
  });
});

describe("TOTP (RFC 6238)", () => {
  const secret = Buffer.from("12345678901234567890", "ascii");

  it("matches the RFC test vector (T=59 gives 94287082, so 287082 with six digits)", () => {
    expect(totpCodeAt(secret, 1)).toBe("287082");
    expect(totpCodeAt(secret, Math.floor(1111111109 / 30))).toBe("081804");
  });

  it("accepts one step of drift, never a reused or older step, never a malformed code", () => {
    const now = 1_700_000_000_000;
    const step = stepAt(now);
    expect(verifyTotp(secret, totpCodeAt(secret, step), now, 0)).toBe(step);
    expect(verifyTotp(secret, totpCodeAt(secret, step - 1), now, 0)).toBe(step - 1);
    expect(verifyTotp(secret, totpCodeAt(secret, step + 1), now, 0)).toBe(step + 1);
    expect(verifyTotp(secret, totpCodeAt(secret, step - 2), now, 0)).toBeNull();
    expect(verifyTotp(secret, totpCodeAt(secret, step), now, step)).toBeNull();
    expect(verifyTotp(secret, totpCodeAt(secret, step - 1), now, step)).toBeNull();
    for (const bad of ["", "12345", "1234567", "abcdef", "12 456"]) {
      expect(verifyTotp(secret, bad, now, 0)).toBeNull();
    }
  });

  it("encodes base32 as RFC 4648", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
  });
});

describe("secret box", () => {
  const key = randomBytes(32);

  it("round-trips and fails on tampering or on another key", () => {
    const secret = randomBytes(20);
    const sealed = sealSecret(key, secret);
    expect(sealed.length).toBe(48);
    expect(openSecret(key, sealed).equals(secret)).toBe(true);
    expect(sealSecret(key, secret).equals(sealed)).toBe(false);
    const tampered = Buffer.from(sealed);
    tampered[40] = tampered[40]! ^ 1;
    expect(() => openSecret(key, tampered)).toThrow();
    expect(() => openSecret(randomBytes(32), sealed)).toThrow();
  });

  it("requires a 32-byte hexadecimal key", () => {
    expect(parseKey("a".repeat(64), "K")).toHaveLength(32);
    for (const bad of [undefined, "", "abc", "z".repeat(64), "a".repeat(63)]) {
      expect(() => parseKey(bad, "K")).toThrow();
    }
  });
});

describe("internal channel", () => {
  const secret = randomBytes(32);
  const body = Buffer.from('{"a":1}');
  const check = (
    overrides: Partial<Parameters<typeof verifyRequest>[0]> = {},
    nonces = new NonceCache(),
  ) => {
    const headers = signRequest(
      secret,
      "POST",
      "/login/begin",
      body,
      1_000_000_000_000,
      "a".repeat(32),
    );
    return verifyRequest({
      secret,
      method: "POST",
      path: "/login/begin",
      body,
      headers,
      nonces,
      nowMs: 1_000_000_000_000,
      ...overrides,
    });
  };

  it("accepts a fresh signed request once and refuses its replay", () => {
    const nonces = new NonceCache();
    expect(check({}, nonces).ok).toBe(true);
    expect(check({}, nonces)).toEqual({ ok: false, reason: "replay" });
  });

  it("refuses a wrong secret, a changed body, path or method, and a stale or future timestamp", () => {
    expect(check({ secret: randomBytes(32) })).toEqual({ ok: false, reason: "signature" });
    expect(check({ body: Buffer.from('{"a":2}') })).toEqual({ ok: false, reason: "signature" });
    expect(check({ path: "/login/finish" })).toEqual({ ok: false, reason: "signature" });
    expect(check({ method: "GET" })).toEqual({ ok: false, reason: "signature" });
    expect(check({ nowMs: 1_000_000_000_000 + CHANNEL_WINDOW_MS + 1 })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(check({ nowMs: 1_000_000_000_000 - CHANNEL_WINDOW_MS - 1 })).toEqual({
      ok: false,
      reason: "stale",
    });
  });

  it("refuses missing or malformed headers, and does not spend a nonce on a bad signature", () => {
    expect(check({ headers: {} })).toEqual({ ok: false, reason: "missing" });
    const nonces = new NonceCache();
    const headers = signRequest(secret, "POST", "/x", body, 1_000_000_000_000, "b".repeat(32));
    expect(
      verifyRequest({
        secret: randomBytes(32),
        method: "POST",
        path: "/x",
        body,
        headers,
        nonces,
        nowMs: 1_000_000_000_000,
      }).ok,
    ).toBe(false);
    expect(
      verifyRequest({
        secret,
        method: "POST",
        path: "/x",
        body,
        headers,
        nonces,
        nowMs: 1_000_000_000_000,
      }).ok,
    ).toBe(true);
    expect(check({ headers: { ...headers, "x-auth-signature": "zz" } }).ok).toBe(false);
  });
});
