// Sorts the records exported from the other site. Nothing is thrown away: each record gets the
// technical problems and the security signals it has, kept apart.

const plain = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

/** Concrete indications, advertised in the text: quarantine, never approvable. */
const SERIOUS: [string, RegExp][] = [
  [
    "termo que indica menor de idade",
    /novinh|\bteens?\b|ninfet|colegia|\b1[0-7] ?anos\b|\bcp\b|infantil|crianca|lolit|adolescent|menor(es)? de idade|\bmlk\b|\bpivet/,
  ],
  [
    "anuncia material sem consentimento",
    /vazad|vazou|flagra|escondid|espiad|caiu na net|ex[- ]?namorad|sem saber|camera oculta|upskirt/,
  ],
  [
    "indica violência ou atividade ilegal",
    /estupr|forcad|\babus|dormindo|bebada|\bzoo|incest|droga/,
  ],
];

/** Words that alone prove nothing: shown to the reviewer, never a reason to exclude. */
const WEAK: [string, RegExp][] = [
  ["fala em amador: confira a origem das imagens", /amador/],
  [
    "parece vender algo: confira a origem",
    /vend|\bpacks?\b|\bpix\b|program|acompanhante|\bgp\b|privacy|onlyfans|\bvip\b|preco|compr/,
  ],
  ["cita escola, estudante ou menor: confira a idade", /escola|estudante|\bmenor(es)?\b/],
];

export function signals(text: string) {
  const value = plain(text);
  const match = (rules: [string, RegExp][]) =>
    rules.filter(([, rule]) => rule.test(value)).map(([name]) => name);
  return { security: match(SERIOUS), alerts: match(WEAK) };
}

export function parseAddress(link: string): { telegramUsername?: string; inviteCode?: string } {
  const value = link.trim();
  const host = String.raw`^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/`;
  const invite = value.match(new RegExp(`${host}(?:\\+|joinchat\\/)([A-Za-z0-9_-]{10,40})`, "i"));
  if (invite) return { inviteCode: invite[1]! };
  const name =
    value.match(new RegExp(`${host}(?:s\\/)?([A-Za-z][A-Za-z0-9_]{4,31})(?:[/?]|$)`, "i")) ??
    value.match(/^@([A-Za-z]\w{4,31})$/) ??
    value.match(/^tg:\/\/resolve\?domain=([A-Za-z]\w{4,31})/);
  return name && name[1]!.toLowerCase() !== "joinchat"
    ? { telegramUsername: name[1]!.toLowerCase() }
    : {};
}

export const CATEGORY_FROM_SOURCE: Record<string, string> = {
  "adulto-geral": "geral",
  "adulto-casais": "casais",
  "adulto-lgbt": "lgbt",
  "adulto-fetiches": "fetiches",
};

/** The same address under another name carries the same alert: a neutral title must not clear it. */
export function spreadSecurity(
  records: { telegramUsername?: string; inviteCode?: string; security: string[] }[],
) {
  const address = (r: (typeof records)[number]) =>
    r.telegramUsername ?? (r.inviteCode ? `+${r.inviteCode}` : "");
  const held = new Set(records.filter((r) => r.security.length > 0).map(address));
  held.delete("");
  for (const record of records) {
    if (record.security.length === 0 && held.has(address(record))) {
      record.security.push("o mesmo endereço aparece em outro cadastro com alerta");
    }
  }
}
