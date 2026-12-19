import { describe, expect, it } from "vitest";
import {
  CANONICAL_TELEGRAM_URL_PREFIX,
  MAX_TELEGRAM_INPUT_LENGTH,
  TELEGRAM_USERNAME_REGEX,
  normalizeTelegramUrl,
  type TelegramUrlErrorCode,
} from "../../src/domain/telegram-url.ts";

// All inputs are fictional. Each row is [original input, expected username or error code].
// Accepted rows use a lowercase username; rejected rows use an error code in capitals.
type Expected = { username: string } | { error: TelegramUrlErrorCode };
const ok = (username: string): Expected => ({ username });
const err = (error: TelegramUrlErrorCode): Expected => ({ error });

const CASES: [string, Expected][] = [
  // --- accepted: hosts and schemes
  ["t.me/canal_exemplo", ok("canal_exemplo")],
  ["https://t.me/canal_exemplo", ok("canal_exemplo")],
  ["http://t.me/canal_exemplo", ok("canal_exemplo")],
  ["HTTPS://T.ME/canal_exemplo", ok("canal_exemplo")],
  ["telegram.me/canal_exemplo", ok("canal_exemplo")],
  ["https://telegram.me/canal_exemplo", ok("canal_exemplo")],
  ["telegram.dog/canal_exemplo", ok("canal_exemplo")],
  ["https://telegram.dog/canal_exemplo", ok("canal_exemplo")],
  ["https://www.t.me/canal_exemplo", ok("canal_exemplo")],
  ["www.telegram.me/canal_exemplo", ok("canal_exemplo")],
  ["https://t.me./canal_exemplo", ok("canal_exemplo")],
  ["https://T.ME./canal_exemplo", ok("canal_exemplo")],
  ["https://t.me:443/canal_exemplo", ok("canal_exemplo")],
  // --- accepted: username forms
  ["https://t.me/Canal_Exemplo", ok("canal_exemplo")],
  ["https://t.me/CANAL_EXEMPLO/", ok("canal_exemplo")],
  ["https://t.me/canal_exemplo/", ok("canal_exemplo")],
  ["https://t.me/abcde", ok("abcde")],
  ["https://t.me/12345", ok("12345")],
  ["https://t.me/_abcd", ok("_abcd")],
  ["https://t.me/abcd_", ok("abcd_")],
  ["https://t.me/a_b_c_d_e", ok("a_b_c_d_e")],
  ["https://t.me/" + "a".repeat(32), ok("a".repeat(32))],
  // --- accepted: noise around the link
  ["  https://t.me/canal_exemplo  ", ok("canal_exemplo")],
  ["https://t.me/canal_exemplo?start=ref", ok("canal_exemplo")],
  ["https://t.me/canal_exemplo/?utm_source=x", ok("canal_exemplo")],
  ["https://t.me/canal_exemplo#topo", ok("canal_exemplo")],
  ["https://t.me/canal_exemplo?a=1#topo", ok("canal_exemplo")],
  // --- accepted: @ and tg://
  ["@canal_exemplo", ok("canal_exemplo")],
  ["@Canal_Exemplo", ok("canal_exemplo")],
  ["tg://resolve?domain=canal_exemplo", ok("canal_exemplo")],
  ["tg://resolve?domain=Canal_Exemplo", ok("canal_exemplo")],
  ["tg://resolve?domain=canal_exemplo&", ok("canal_exemplo")],
  ["tg:resolve?domain=canal_exemplo", ok("canal_exemplo")],
  ["TG://RESOLVE?domain=canal_exemplo", ok("canal_exemplo")],
  // --- empty and size
  ["", err("EMPTY")],
  ["   ", err("EMPTY")],
  ["\n\t", err("EMPTY")],
  ["https://t.me/" + "a".repeat(MAX_TELEGRAM_INPUT_LENGTH), err("TOO_LONG")],
  // --- characters
  ["https://t.me/canaé_exemplo", err("NON_ASCII")],
  ["https://ｔ.ｍｅ/canal_exemplo", err("NON_ASCII")],
  ["https://t.mе/canal_exemplo", err("NON_ASCII")],
  ["https://t.me/ｃanal_exemplo", err("NON_ASCII")],
  ["https://t.me/canal_exemplo\u200b", err("NON_ASCII")],
  ["https://t.me/canal\u0000exemplo", err("INVALID_CHARACTERS")],
  ["https://t.me/canal\nexemplo", err("INVALID_CHARACTERS")],
  ["https://t.me\\canal_exemplo", err("INVALID_CHARACTERS")],
  // --- schemes
  ["javascript:alert(1)", err("UNSUPPORTED_SCHEME")],
  ["ftp://t.me/canal_exemplo", err("UNSUPPORTED_SCHEME")],
  ["file:///etc/passwd", err("UNSUPPORTED_SCHEME")],
  ["data:text/html,hi", err("UNSUPPORTED_SCHEME")],
  ["mailto:alguem@exemplo.com", err("UNSUPPORTED_SCHEME")],
  // --- hosts
  ["https://evil.com/canal_exemplo", err("HOST_NOT_ALLOWED")],
  ["https://evil.com/t.me/canal_exemplo", err("HOST_NOT_ALLOWED")],
  ["https://t.me.evil.com/canal_exemplo", err("HOST_NOT_ALLOWED")],
  ["https://evilt.me/canal_exemplo", err("HOST_NOT_ALLOWED")],
  ["https://sub.t.me/canal_exemplo", err("HOST_NOT_ALLOWED")],
  ["https://t.me../canal_exemplo", err("HOST_NOT_ALLOWED")],
  ["https://xn--t-me-9ya.com/canal_exemplo", err("HOST_NOT_ALLOWED")],
  ["https://127.0.0.1/canal_exemplo", err("HOST_NOT_ALLOWED")],
  ["canal_exemplo", err("HOST_NOT_ALLOWED")],
  // --- credentials and port
  ["https://user:senha@t.me/canal_exemplo", err("HAS_CREDENTIALS")],
  ["https://user@t.me/canal_exemplo", err("HAS_CREDENTIALS")],
  ["https://t.me:8443/canal_exemplo", err("HAS_PORT")],
  ["t.me:8080/canal_exemplo", err("HAS_PORT")],
  // --- private invites (valid on Telegram, outside the v1 policy)
  ["https://t.me/+AbCdEfGhIj", err("PRIVATE_INVITE")],
  ["https://t.me/joinchat/AAAAAEabc", err("PRIVATE_INVITE")],
  ["https://t.me/JoinChat/AAAAAEabc", err("PRIVATE_INVITE")],
  ["tg://join?invite=AbCdEf", err("PRIVATE_INVITE")],
  // --- message and preview links (valid on Telegram or unconfirmed, outside the v1 policy)
  ["https://t.me/canal_exemplo/123", err("MESSAGE_LINK")],
  ["https://t.me/canal_exemplo/123?single", err("MESSAGE_LINK")],
  ["https://t.me/c/1234567/89", err("MESSAGE_LINK")],
  ["tg://resolve?domain=canal_exemplo&post=12", err("MESSAGE_LINK")],
  ["tg://privatepost?channel=1234&post=5", err("MESSAGE_LINK")],
  ["https://t.me/s/canal_exemplo", err("PREVIEW_LINK")],
  ["https://t.me/s/canal_exemplo/55", err("PREVIEW_LINK")],
  // --- Telegram features that are not communities
  ["https://t.me/addstickers/pacote", err("RESERVED_PATH")],
  ["https://t.me/share/url?url=x", err("RESERVED_PATH")],
  ["https://t.me/proxy?server=1", err("RESERVED_PATH")],
  ["https://t.me/login/12345", err("RESERVED_PATH")],
  ["https://t.me/addlist/abcdef", err("RESERVED_PATH")],
  ["https://t.me/socks?server=1", err("RESERVED_PATH")],
  ["tg://settings", err("UNSUPPORTED_TG_LINK")],
  ["tg://msg?text=oi", err("UNSUPPORTED_TG_LINK")],
  // --- paths
  ["https://t.me/canal_exemplo/extra", err("EXTRA_PATH_SEGMENTS")],
  ["https://t.me/canal_exemplo/extra/mais", err("EXTRA_PATH_SEGMENTS")],
  ["https://t.me//canal_exemplo", err("INVALID_PATH")],
  ["https://t.me/canal_exemplo//", err("INVALID_PATH")],
  ["https://t.me/../canal_exemplo", err("INVALID_PATH")],
  ["https://t.me/./canal_exemplo", err("INVALID_PATH")],
  ["https://t.me/canal_exemplo/..", err("INVALID_PATH")],
  ["https://t.me/canal%5Fexemplo", err("PERCENT_ENCODING")],
  ["https://t.me/canal_exemplo%0A", err("PERCENT_ENCODING")],
  ["tg://resolve?domain=canal%5Fexemplo", err("PERCENT_ENCODING")],
  // --- missing username
  ["https://t.me", err("MISSING_USERNAME")],
  ["https://t.me/", err("MISSING_USERNAME")],
  ["t.me", err("MISSING_USERNAME")],
  ["@", err("MISSING_USERNAME")],
  ["tg://resolve", err("MISSING_USERNAME")],
  ["tg://resolve?domain=", err("MISSING_USERNAME")],
  // --- username format (collectible-length names are not inferred, just outside the v1 format)
  ["https://t.me/abcd", err("USERNAME_INVALID")],
  ["https://t.me/ab", err("USERNAME_INVALID")],
  ["https://t.me/" + "a".repeat(33), err("USERNAME_INVALID")],
  ["https://t.me/canal-exemplo", err("USERNAME_INVALID")],
  ["https://t.me/canal.exemplo", err("USERNAME_INVALID")],
  ["https://t.me/canal exemplo", err("INVALID_CHARACTERS")],
  ["@abcd", err("USERNAME_INVALID")],
  ["@canal exemplo", err("INVALID_CHARACTERS")],
  ["tg://resolve?domain=canal+exemplo", err("USERNAME_INVALID")],
  ["tg://resolve?domain=%63anal_exemplo", err("PERCENT_ENCODING")],
  ["tg://resolve?domain=abcd", err("USERNAME_INVALID")],
  // --- malformed
  ["https://", err("INVALID_URL")],
  ["http://[::1", err("INVALID_URL")],
  ["tg://resolve?domain=a&domain=b", err("INVALID_URL")],
  ["tg://resolve?domain=canal_exemplo&domain=canal_exemplo", err("INVALID_URL")],
  ["tg://resolve?domain=canal_exemplo&text=oi", err("INVALID_URL")],
  ["tg://resolve?text=oi&domain=canal_exemplo", err("INVALID_URL")],
  ["tg://resolve?domain=canal_exemplo&start=ref", err("INVALID_URL")],
  ["tg://resolve?domain=canal_exemplo&startattach", err("INVALID_URL")],
  ["tg://resolve?domain=canal_exemplo&=x", err("INVALID_URL")],
  ["tg://resolve?foo=canal_exemplo", err("INVALID_URL")],
  ["tg://resolve?Domain=canal_exemplo", err("INVALID_URL")],
  ["tg://resolve?domain%3Dcanal_exemplo", err("INVALID_URL")],
  ["tg://resolve?dom%61in=canal_exemplo", err("INVALID_URL")],
  ["tg://resolve?domain=canal_exemplo%26post%3D1", err("PERCENT_ENCODING")],
  ["tg://resolve?domain=canal_exemplo&post=", err("MESSAGE_LINK")],
  ["tg://resolve?post=12&domain=canal_exemplo", err("MESSAGE_LINK")],
  ["tg://resolve?domain=canal_exemplo&post=12&comment=3", err("MESSAGE_LINK")],
  ["tg://resolve?invite=AbCdEf", err("PRIVATE_INVITE")],
  ["tg://resolve?", err("MISSING_USERNAME")],
  ["tg://resolve?&", err("MISSING_USERNAME")],
  ["tg://resolve?domain", err("MISSING_USERNAME")],
  ["tg://join?invite=AbCdEf&domain=canal_exemplo", err("PRIVATE_INVITE")],
];

describe("normalizeTelegramUrl: table of original inputs", () => {
  it("has at least 60 cases, with accepted and rejected ones", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(60);
    expect(CASES.filter(([, e]) => "username" in e).length).toBeGreaterThanOrEqual(20);
    expect(CASES.filter(([, e]) => "error" in e).length).toBeGreaterThanOrEqual(40);
  });

  it("covers every error code", () => {
    const seen = new Set(CASES.flatMap(([, e]) => ("error" in e ? [e.error] : [])));
    const codes: TelegramUrlErrorCode[] = [
      "EMPTY",
      "TOO_LONG",
      "NON_ASCII",
      "INVALID_CHARACTERS",
      "INVALID_URL",
      "UNSUPPORTED_SCHEME",
      "UNSUPPORTED_TG_LINK",
      "HOST_NOT_ALLOWED",
      "HAS_CREDENTIALS",
      "HAS_PORT",
      "PRIVATE_INVITE",
      "MESSAGE_LINK",
      "PREVIEW_LINK",
      "RESERVED_PATH",
      "PERCENT_ENCODING",
      "INVALID_PATH",
      "EXTRA_PATH_SEGMENTS",
      "MISSING_USERNAME",
      "USERNAME_INVALID",
    ];
    expect(codes.filter((code) => !seen.has(code))).toEqual([]);
  });

  it.each(
    CASES.map(
      ([input, expected]) =>
        [input.length > 70 ? input.slice(0, 70) + "..." : input, input, expected] as const,
    ),
  )("%j", (_label, input, expected) => {
    const result = normalizeTelegramUrl(input);
    if ("username" in expected) {
      expect(result).toEqual({
        ok: true,
        username: expected.username,
        url: `${CANONICAL_TELEGRAM_URL_PREFIX}${expected.username}`,
      });
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(expected.error);
    }
  });
});

describe("normalizeTelegramUrl: properties", () => {
  const accepted = CASES.flatMap(([input, expected]) => ("username" in expected ? [input] : []));

  it("every accepted result is canonical and matches the database format", () => {
    for (const input of accepted) {
      const result = normalizeTelegramUrl(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.username).toMatch(TELEGRAM_USERNAME_REGEX);
        expect(result.url).toBe(`https://t.me/${result.username}`);
      }
    }
  });

  it("is idempotent: normalising the normalised URL gives the same result", () => {
    for (const input of accepted) {
      const first = normalizeTelegramUrl(input);
      if (!first.ok) throw new Error("setup");
      expect(normalizeTelegramUrl(first.url)).toEqual(first);
      expect(normalizeTelegramUrl(`@${first.username}`)).toEqual(first);
    }
  });

  it("different spellings of the same community converge on one URL", () => {
    const spellings = [
      "t.me/Canal_Exemplo",
      "https://telegram.me/canal_exemplo/",
      "http://www.t.me/CANAL_EXEMPLO?start=1#x",
      "@canal_exemplo",
      "tg://resolve?domain=Canal_Exemplo",
    ];
    const urls = new Set(spellings.map((s) => (normalizeTelegramUrl(s) as { url: string }).url));
    expect([...urls]).toEqual(["https://t.me/canal_exemplo"]);
  });

  it("never throws, whatever the input", () => {
    const weird: unknown[] = [
      undefined,
      null,
      0,
      1.5,
      true,
      {},
      [],
      ["https://t.me/canal_exemplo"],
      Symbol.iterator.toString(),
      "%",
      "%%%",
      "https://%",
      "http://:",
      "://",
      "//t.me/canal_exemplo",
      "t.me:/canal_exemplo",
      "https://t.me/?",
      "https://t.me/#",
      "[",
      "((((",
      "\u0000",
      "a".repeat(5000),
      "https://t.me/" + "%41".repeat(50),
      "tg:",
      "tg://",
      "tg:///",
      "@@",
      "@@canal_exemplo",
    ];
    for (const value of weird) {
      const result = normalizeTelegramUrl(value);
      expect(typeof result.ok).toBe("boolean");
    }
  });

  it("non-string inputs are rejected as EMPTY", () => {
    for (const value of [undefined, null, 5, {}, []]) {
      const result = normalizeTelegramUrl(value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("EMPTY");
    }
  });

  it("deterministic fuzz: nothing outside the accepted grammar is ever accepted", () => {
    // Fixed-seed generator (no randomness between runs).
    let seed = 20261219;
    const next = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    const alphabet = "abcXYZ019_-./:?#@%+ \\=&~!";
    for (let i = 0; i < 3000; i++) {
      const length = 1 + Math.floor(next() * 40);
      let text = "";
      for (let j = 0; j < length; j++)
        text += alphabet.charAt(Math.floor(next() * alphabet.length));
      const result = normalizeTelegramUrl(text);
      if (result.ok) {
        // Anything accepted must be a clean username in the canonical shape.
        expect(result.username).toMatch(TELEGRAM_USERNAME_REGEX);
        expect(result.url).toBe(`https://t.me/${result.username}`);
      }
    }
  });
});

describe("normalizeTelegramUrl: error classification (policy vs invalid)", () => {
  it.each([
    ["https://t.me/+AbCdEfGhIj", "PRIVATE_INVITE"],
    ["https://t.me/joinchat/AAAA", "PRIVATE_INVITE"],
    ["tg://join?invite=abc", "PRIVATE_INVITE"],
    ["https://t.me/canal_exemplo/10", "MESSAGE_LINK"],
    ["https://t.me/c/123/4", "MESSAGE_LINK"],
    ["https://t.me/s/canal_exemplo", "PREVIEW_LINK"],
  ])("%s is outside the v1 policy, not invalid", (input, code) => {
    const result = normalizeTelegramUrl(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(code);
      expect(result.error.kind).toBe("outside_policy");
      expect(result.error.message).toMatch(/MegaGrupos/);
    }
  });

  it.each([
    "https://evil.com/x",
    "javascript:alert(1)",
    "https://t.me/abcd",
    "https://t.me/a%41bcde",
  ])("%s is invalid", (input) => {
    const result = normalizeTelegramUrl(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("invalid");
  });

  it("does not treat short usernames as collectibles: they are just outside the v1 format", () => {
    const result = normalizeTelegramUrl("https://t.me/abcd");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("USERNAME_INVALID");
      expect(result.error.message).not.toMatch(/colecion/i);
    }
  });

  it("every error has a Portuguese message", () => {
    for (const [input, expected] of CASES) {
      if (!("error" in expected)) continue;
      const result = normalizeTelegramUrl(input);
      if (!result.ok) expect(result.error.message.length).toBeGreaterThan(10);
    }
  });
});
