// Reads the public preview page of a username (https://t.me/<username>). No login, no API key.
export type Preview =
  | { status: "community"; type: "group" | "channel"; title: string; description: string }
  | { status: "missing" }
  | { status: "not_community" }
  | { status: "unreachable" };

const decode = (html: string) =>
  html
    .replace(/<br\s*\/?>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();

export function parsePreview(html: string): Preview {
  const title = /class="tgme_page_title"[^>]*>\s*<span[^>]*>([\s\S]*?)<\/span>/.exec(html)?.[1];
  // A username nobody uses still answers 200, with a generic "Contact" page without a title.
  if (title === undefined) return { status: "missing" };
  const extra = decode(/class="tgme_page_extra">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "");
  const type = /subscriber/.test(extra) ? "channel" : /member/.test(extra) ? "group" : undefined;
  // People and bots show their "@name" there instead of an audience.
  if (!type) return { status: "not_community" };
  const description = /class="tgme_page_description"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
  return { status: "community", type, title: decode(title), description: decode(description) };
}

export async function fetchPreview(username: string): Promise<Preview> {
  try {
    const response = await fetch(`https://t.me/${username}`, {
      headers: { "user-agent": "catalog-link-check" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return { status: "unreachable" };
    return parsePreview(await response.text());
  } catch {
    return { status: "unreachable" };
  }
}
