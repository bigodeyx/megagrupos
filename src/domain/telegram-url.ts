/**
 * Normalisation of Telegram links for the catalogue.
 *
 * Pure function, no I/O. It never throws and never guesses: an input is either turned into the
 * canonical `https://t.me/<username>` form or rejected with a typed error.
 *
 * Product policy (docs/STAGE-2-DELIVERY-3-PLAN.md, 4.1 and 14.5): v1 only accepts public links by
 * username. Private invites, message links and the `/s/` preview form are valid Telegram formats
 * but are outside the MegaGrupos v1 policy; they are reported as `outside_policy`, not as invalid.
 * Usernames follow the documented regular-username format (5-32 of a-z, 0-9, underscore).
 * Collectible usernames are never inferred from length.
 */

export const TELEGRAM_USERNAME_REGEX = /^[a-z0-9_]{5,32}$/;
export const MAX_TELEGRAM_INPUT_LENGTH = 300;
export const CANONICAL_TELEGRAM_URL_PREFIX = "https://t.me/";

/** Hosts documented by Telegram for public username links (https://core.telegram.org/api/links). */
const ALLOWED_HOSTS = new Set(["t.me", "telegram.me", "telegram.dog"]);

/** First path segments that are Telegram features, not usernames. */
const RESERVED_FIRST_SEGMENTS = new Set([
  "addstickers",
  "addemoji",
  "addtheme",
  "addlist",
  "share",
  "proxy",
  "socks",
  "login",
  "web",
  "setlanguage",
  "bg",
  "invoice",
  "boost",
  "giftcode",
  "confirmphone",
  "contact",
  "iv",
  "www",
]);

export type TelegramUrlErrorCode =
  | "EMPTY"
  | "TOO_LONG"
  | "NON_ASCII"
  | "INVALID_CHARACTERS"
  | "INVALID_URL"
  | "UNSUPPORTED_SCHEME"
  | "UNSUPPORTED_TG_LINK"
  | "HOST_NOT_ALLOWED"
  | "HAS_CREDENTIALS"
  | "HAS_PORT"
  | "PRIVATE_INVITE"
  | "MESSAGE_LINK"
  | "PREVIEW_LINK"
  | "RESERVED_PATH"
  | "PERCENT_ENCODING"
  | "INVALID_PATH"
  | "EXTRA_PATH_SEGMENTS"
  | "MISSING_USERNAME"
  | "USERNAME_INVALID";

/**
 * `invalid`: the input is not an acceptable link.
 * `outside_policy`: a format Telegram itself supports (or may support) that MegaGrupos v1 does not accept.
 */
export type TelegramUrlErrorKind = "invalid" | "outside_policy";

export interface TelegramUrlError {
  code: TelegramUrlErrorCode;
  kind: TelegramUrlErrorKind;
  message: string;
}

export type TelegramUrlResult =
  { ok: true; username: string; url: string } | { ok: false; error: TelegramUrlError };

const MESSAGES: Record<TelegramUrlErrorCode, [TelegramUrlErrorKind, string]> = {
  EMPTY: ["invalid", "Informe o link do grupo ou canal."],
  TOO_LONG: ["invalid", "O link é longo demais."],
  NON_ASCII: ["invalid", "O link contém caracteres não ASCII."],
  INVALID_CHARACTERS: ["invalid", "O link contém espaços ou caracteres de controle."],
  INVALID_URL: ["invalid", "Não foi possível interpretar o link."],
  UNSUPPORTED_SCHEME: ["invalid", "Use um link http, https ou tg."],
  UNSUPPORTED_TG_LINK: ["invalid", "Esse tipo de link tg:// não é um link de grupo ou canal."],
  HOST_NOT_ALLOWED: ["invalid", "O endereço precisa ser t.me, telegram.me ou telegram.dog."],
  HAS_CREDENTIALS: ["invalid", "O link não pode conter usuário ou senha."],
  HAS_PORT: ["invalid", "O link não pode conter porta."],
  PRIVATE_INVITE: [
    "outside_policy",
    "Convites privados são válidos no Telegram, mas o MegaGrupos só aceita links públicos por username.",
  ],
  MESSAGE_LINK: [
    "outside_policy",
    "Links de mensagem são válidos no Telegram, mas o MegaGrupos só aceita o link do grupo ou canal.",
  ],
  PREVIEW_LINK: [
    "outside_policy",
    "O link de visualização (/s/) não é aceito pelo MegaGrupos; use o link direto t.me/usuario.",
  ],
  RESERVED_PATH: ["invalid", "Esse endereço é uma função do Telegram, não um grupo ou canal."],
  PERCENT_ENCODING: ["invalid", "O link não pode conter caracteres codificados com %."],
  INVALID_PATH: ["invalid", "O caminho do link é inválido."],
  EXTRA_PATH_SEGMENTS: ["invalid", "O link deve conter apenas o nome de usuário."],
  MISSING_USERNAME: ["invalid", "O link não contém um nome de usuário."],
  USERNAME_INVALID: [
    "invalid",
    "O nome de usuário deve ter de 5 a 32 caracteres: letras a-z, números e sublinhado.",
  ],
};

function fail(code: TelegramUrlErrorCode): TelegramUrlResult {
  const [kind, message] = MESSAGES[code];
  return { ok: false, error: { code, kind, message } };
}

function succeed(username: string): TelegramUrlResult {
  return { ok: true, username, url: `${CANONICAL_TELEGRAM_URL_PREFIX}${username}` };
}

/** Validates a candidate username (any case) and succeeds with the lowercase form. */
function fromUsername(candidate: string): TelegramUrlResult {
  const username = candidate.toLowerCase();
  return TELEGRAM_USERNAME_REGEX.test(username) ? succeed(username) : fail("USERNAME_INVALID");
}

function fromTgLink(raw: string): TelegramUrlResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail("INVALID_URL");
  }
  if (url.username !== "" || url.password !== "") return fail("HAS_CREDENTIALS");
  // "tg://resolve?x" has the action as host, "tg:resolve?x" has it as path.
  const action = (url.host || url.pathname.replace(/^\/+/, "")).toLowerCase();
  if (action === "join") return fail("PRIVATE_INVITE");
  if (action === "privatepost") return fail("MESSAGE_LINK");
  if (action !== "resolve") return fail("UNSUPPORTED_TG_LINK");
  // Work on the raw query: URLSearchParams would silently decode %xx and "+".
  const pairs = url.search
    .slice(1)
    .split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const separator = pair.indexOf("=");
      return separator < 0
        ? { key: pair, value: "" }
        : { key: pair.slice(0, separator), value: pair.slice(separator + 1) };
    });
  // A bare "tg://resolve" has no domain; an empty query is not a parameter.
  if (pairs.length === 0) return fail("MISSING_USERNAME");
  // Precedence: a message reference or a private invite is reported as such, whatever else is there.
  if (pairs.some((pair) => pair.key === "post")) return fail("MESSAGE_LINK");
  if (pairs.some((pair) => pair.key === "invite")) return fail("PRIVATE_INVITE");
  // The public contract is exactly one parameter, "domain": nothing extra and nothing repeated.
  if (pairs.length !== 1) return fail("INVALID_URL");
  const only = pairs[0];
  if (only === undefined || only.key !== "domain") return fail("INVALID_URL");
  const domain = only.value;
  if (domain === "") return fail("MISSING_USERNAME");
  if (domain.includes("%")) return fail("PERCENT_ENCODING");
  return fromUsername(domain);
}

export function normalizeTelegramUrl(input: unknown): TelegramUrlResult {
  if (typeof input !== "string") return fail("EMPTY");
  const text = input.trim();
  if (text === "") return fail("EMPTY");
  if (text.length > MAX_TELEGRAM_INPUT_LENGTH) return fail("TOO_LONG");
  if (/[^\x00-\x7F]/.test(text)) return fail("NON_ASCII");
  if (/[\s\x00-\x1F\x7F]/.test(text) || text.includes("\\")) return fail("INVALID_CHARACTERS");

  // "@username" is not a URL.
  if (text.startsWith("@")) {
    const rest = text.slice(1);
    return rest === "" ? fail("MISSING_USERNAME") : fromUsername(rest);
  }

  // A scheme is "word:" unless the colon introduces a port ("t.me:8443/x").
  const schemeMatch = /^([a-z][a-z0-9+.-]*):(?!\d+(?:[/?#]|$))/i.exec(text);
  if (schemeMatch) {
    const scheme = (schemeMatch[1] ?? "").toLowerCase();
    if (scheme === "tg") return fromTgLink(text);
    if (scheme !== "http" && scheme !== "https") return fail("UNSUPPORTED_SCHEME");
  }

  let url: URL;
  try {
    url = new URL(schemeMatch ? text : `https://${text}`);
  } catch {
    return fail("INVALID_URL");
  }

  if (url.username !== "" || url.password !== "") return fail("HAS_CREDENTIALS");
  if (url.port !== "") return fail("HAS_PORT");

  let host = url.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("www.")) host = host.slice(4);
  if (!ALLOWED_HOSTS.has(host)) return fail("HOST_NOT_ALLOWED");

  const rawPath = text.split(/[?#]/)[0] ?? "";
  if (/\/\.\.?(?:\/|$)/.test(rawPath)) return fail("INVALID_PATH");
  if (url.pathname.includes("%")) return fail("PERCENT_ENCODING");

  const segments = url.pathname.split("/").slice(1);
  if (segments.length > 0 && segments[segments.length - 1] === "") segments.pop();
  if (segments.some((segment) => segment === "")) return fail("INVALID_PATH");

  const first = segments[0];
  if (first === undefined) return fail("MISSING_USERNAME");
  const lowerFirst = first.toLowerCase();

  if (first.startsWith("+") || lowerFirst === "joinchat") return fail("PRIVATE_INVITE");
  if (lowerFirst === "s") return fail("PREVIEW_LINK");
  if (lowerFirst === "c") return fail("MESSAGE_LINK");
  if (RESERVED_FIRST_SEGMENTS.has(lowerFirst)) return fail("RESERVED_PATH");

  if (segments.length > 1) {
    return /^\d+$/.test(segments[1] ?? "") ? fail("MESSAGE_LINK") : fail("EXTRA_PATH_SEGMENTS");
  }
  return fromUsername(first);
}
