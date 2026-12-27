// Reports about the adult section. Development store: it lives in the server process and is lost on
// restart. A real one needs the database, moderators and a retention policy.

export const REPORT_REASONS = {
  minor: "Indício de menor de idade",
  intimate: "Imagem íntima sem consentimento",
  exploitation: "Exploração, coação ou tráfico",
  illegal: "Outro conteúdo ilegal",
  copyright: "Direitos autorais",
  rating: "Classificação etária errada",
  other: "Outro motivo",
} as const;

export type ReportReason = keyof typeof REPORT_REASONS;

/** These take the listing down at once, until a person decides. */
export const SEVERE_REASONS: ReadonlySet<ReportReason> = new Set([
  "minor",
  "intimate",
  "exploitation",
]);

export const MAX_DETAILS = 1000;
const MAX_REPORTS = 200;

export interface Report {
  protocol: string;
  slug: string;
  reason: ReportReason;
  details: string;
  contact: string;
  suspends: boolean;
}

// On globalThis so that pages and server actions see the same list.
const store = ((globalThis as { adultReports?: Report[] }).adultReports ??= []);

export type ReportResult = { ok: true; report: Report } | { ok: false; error: string };

export function fileReport(
  input: { slug: string; reason: string; details: string; contact: string },
  known: (slug: string) => boolean,
): ReportResult {
  const slug = input.slug.trim();
  const details = input.details.trim();
  const contact = input.contact.trim();
  if (!known(slug)) return { ok: false, error: "Escolha uma ficha da lista." };
  if (!Object.hasOwn(REPORT_REASONS, input.reason)) {
    return { ok: false, error: "Escolha o motivo." };
  }
  if (details.length > MAX_DETAILS) {
    return { ok: false, error: `Use no máximo ${MAX_DETAILS} caracteres.` };
  }
  if (contact && (contact.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(contact))) {
    return { ok: false, error: "Informe um e-mail válido ou deixe o campo vazio." };
  }
  // A severe report is never refused for volume.
  const reason = input.reason as ReportReason;
  const suspends = SEVERE_REASONS.has(reason);
  if (store.length >= MAX_REPORTS && !suspends) {
    return { ok: false, error: "Fila cheia. Envie o pedido por e-mail." };
  }
  const report: Report = {
    protocol: crypto.randomUUID().slice(0, 8).toUpperCase(),
    slug,
    reason,
    details,
    contact,
    suspends,
  };
  store.push(report);
  return { ok: true, report };
}

export const isSuspended = (slug: string) => store.some((r) => r.slug === slug && r.suspends);

/** For tests. */
export const clearReports = () => void store.splice(0);
