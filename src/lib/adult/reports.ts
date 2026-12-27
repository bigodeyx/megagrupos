// Rules of the reports: validation, priority, protection against abuse and the moderators' steps.
// They are pure, so that the in-memory and the PostgreSQL stores behave the same.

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

/** 1 is looked at first. */
export const PRIORITY: Record<ReportReason, number> = {
  minor: 1,
  intimate: 2,
  exploitation: 2,
  illegal: 3,
  rating: 4,
  copyright: 5,
  other: 6,
};

/** Potentially illegal: the listing goes down at once, until people decide. */
export const SEVERE_REASONS: ReadonlySet<ReportReason> = new Set([
  "minor",
  "intimate",
  "exploitation",
  "illegal",
]);

export const MAX_DETAILS = 1000;
export const MAX_NOTE = 500;
export const WINDOW_MS = 24 * 60 * 60 * 1000;
/** Per address and day. Reports of a minor are outside every limit. */
export const MAX_SUSPENSIONS = 5;
export const MAX_OTHER_REPORTS = 10;
const BURST = 3;

export type ReportStatus = "open" | "reviewing" | "actioned" | "dismissed";
export type Flag = "burst" | "limit";

export interface ReportInput {
  slug: string;
  reason: string;
  details: string;
  contact: string;
  /**
   * Keyed hash of the address, never the address. Null when no trusted source of it is configured:
   * then nothing is limited or merged, because one shared bucket would let anyone use it up.
   */
  reporter: string | null;
}

export interface Report {
  protocol: string;
  slug: string;
  reason: ReportReason;
  details: string;
  contact: string;
  status: ReportStatus;
  priority: number;
  suspends: boolean;
  flag?: Flag;
  createdAt: number;
  /** When the moderator was told of a grave report. */
  alertedAt?: number;
}

export type Decision = "take" | "uphold" | "restore";

export interface HistoryEntry {
  action: "take" | "uphold" | "propose_restore" | "restore";
  moderator: string;
  note: string;
  at: number;
}

/** `created` is false for a repeated report, so that it is not announced twice. */
export type ReportResult =
  { ok: true; report: Report; created: boolean } | { ok: false; error: string };
export type DecisionResult =
  { ok: true; status: ReportStatus; awaitingSecond?: true } | { ok: false; error: string };

export interface ReportStore {
  file(input: ReportInput): Promise<ReportResult>;
  markAlerted(protocol: string): Promise<void>;
  /** Records that must not be shown. */
  hidden(): Promise<Set<string>>;
  /** Open work: most urgent first, then oldest. */
  queue(): Promise<Report[]>;
  decide(
    protocol: string,
    step: Decision,
    moderator: string,
    note?: string,
  ): Promise<DecisionResult>;
  history(protocol: string): Promise<HistoryEntry[]>;
}

export function validateReport(
  input: ReportInput,
  known: (slug: string) => boolean,
): { ok: true; value: ReportInput & { reason: ReportReason } } | { ok: false; error: string } {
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
  const reason = input.reason as ReportReason;
  return { ok: true, value: { ...input, slug, details, contact, reason } };
}

/**
 * What to do with a new report, given what the same address sent in the last day. A repeated report
 * is answered with the first one. Minor reports always suspend. Other severe reasons suspend up to a
 * limit of different records, after which they are still accepted and queued with their priority.
 */
export function triage(
  input: { slug: string; reason: ReportReason },
  recent: Report[],
):
  | { kind: "duplicate"; report: Report }
  | { kind: "refused"; error: string }
  | { kind: "accept"; priority: number; suspends: boolean; flag?: Flag } {
  const same = recent.find(
    (r) =>
      r.slug === input.slug &&
      r.reason === input.reason &&
      (r.status === "open" || r.status === "reviewing"),
  );
  if (same) return { kind: "duplicate", report: same };
  const priority = PRIORITY[input.reason];
  if (!SEVERE_REASONS.has(input.reason)) {
    if (recent.filter((r) => !SEVERE_REASONS.has(r.reason)).length >= MAX_OTHER_REPORTS) {
      return { kind: "refused", error: "Limite diário atingido. Envie o pedido por e-mail." };
    }
    return { kind: "accept", priority, suspends: false };
  }
  const suspended = new Set(recent.filter((r) => r.suspends).map((r) => r.slug));
  const overLimit =
    input.reason !== "minor" && !suspended.has(input.slug) && suspended.size >= MAX_SUSPENSIONS;
  const burst = recent.filter((r) => SEVERE_REASONS.has(r.reason)).length + 1 >= BURST;
  return {
    kind: "accept",
    priority,
    suspends: !overLimit,
    ...(overLimit ? { flag: "limit" as const } : burst ? { flag: "burst" as const } : {}),
  };
}

export const hides = (r: Pick<Report, "status" | "suspends">) =>
  r.status === "actioned" || (r.suspends && r.status !== "dismissed");

export const byUrgency = (a: Report, b: Report) =>
  a.priority - b.priority || a.createdAt - b.createdAt;

/**
 * The effect of a moderator's step. Restoring a potentially illegal record needs a second person,
 * as the serious reports of the general catalogue already do.
 */
export function nextState(
  report: Pick<Report, "status" | "reason">,
  step: Decision,
  moderator: string,
  history: HistoryEntry[],
):
  | { ok: true; status: ReportStatus; action: HistoryEntry["action"] }
  | { ok: false; error: string } {
  const who = moderator.trim();
  if (!who || who.length > 60) return { ok: false, error: "moderator required" };
  if (report.status === "actioned" || report.status === "dismissed") {
    return { ok: false, error: "already decided" };
  }
  if (step === "take") return { ok: true, status: "reviewing", action: "take" };
  if (step === "uphold") return { ok: true, status: "actioned", action: "uphold" };
  if (!SEVERE_REASONS.has(report.reason)) {
    return { ok: true, status: "dismissed", action: "restore" };
  }
  const proposal = history.find((h) => h.action === "propose_restore");
  if (!proposal) return { ok: true, status: "reviewing", action: "propose_restore" };
  if (proposal.moderator.toLowerCase() === who.toLowerCase()) {
    return { ok: false, error: "a second moderator must confirm" };
  }
  return { ok: true, status: "dismissed", action: "restore" };
}
