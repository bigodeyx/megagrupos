import { normalizeTelegramUrl } from "../../domain/telegram-url.ts";

export interface Submission {
  type: "group" | "channel";
  title: string;
  description: string | null;
  rawUrl: string;
  username: string;
  url: string;
  category: string;
  contact: string | null;
}

export type ParsedSubmission = { ok: true; value: Submission } | { ok: false; message: string };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const clean = (value: unknown) =>
  typeof value === "string"
    ? value
        .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";

/** Validates what the visitor typed. Everything here is untrusted. */
export function parseSubmission(
  read: (name: string) => unknown,
  categorySlugs: readonly string[],
): ParsedSubmission {
  const fail = (message: string) => ({ ok: false as const, message });
  const type = clean(read("type"));
  if (type !== "group" && type !== "channel") return fail("Escolha se é grupo ou canal.");
  const title = clean(read("title"));
  if (title.length < 3 || title.length > 120) return fail("O nome deve ter de 3 a 120 caracteres.");
  const rawUrl = clean(read("link"));
  const link = normalizeTelegramUrl(rawUrl);
  if (!link.ok) return fail("Informe um link público, como https://t.me/nome.");
  const category = clean(read("category"));
  if (!categorySlugs.includes(category)) return fail("Escolha uma categoria.");
  const description = clean(read("description"));
  if (description.length > 2000) return fail("A descrição pode ter até 2000 caracteres.");
  const contact = clean(read("contact"));
  if (contact && (contact.length > 254 || !EMAIL.test(contact))) {
    return fail("O e-mail informado não parece válido.");
  }
  return {
    ok: true,
    value: {
      type,
      title,
      description: description || null,
      rawUrl,
      username: link.username,
      url: link.url,
      category,
      contact: contact || null,
    },
  };
}
