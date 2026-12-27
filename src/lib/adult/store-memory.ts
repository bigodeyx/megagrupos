// Development store: it lives in the server process and is lost on restart.
import {
  byUrgency,
  hides,
  MAX_NOTE,
  nextState,
  triage,
  validateReport,
  WINDOW_MS,
  type HistoryEntry,
  type Report,
  type ReportStore,
} from "./reports.ts";

type Row = Report & { reporter: string | null; history: HistoryEntry[] };

function publicReport(row: Row): Report {
  const report: Partial<Row> = { ...row };
  delete report.reporter;
  delete report.history;
  return report as Report;
}

export function createMemoryStore(
  known: (slug: string) => boolean,
  now: () => number = Date.now,
  rows: Row[] = [],
): ReportStore {
  return {
    async file(input) {
      const checked = validateReport(input, known);
      if (!checked.ok) return checked;
      const { slug, reason, details, contact, reporter } = checked.value;
      const recent = reporter
        ? rows.filter((r) => r.reporter === reporter && r.createdAt > now() - WINDOW_MS)
        : [];
      const decided = triage({ slug, reason }, recent);
      if (decided.kind === "refused") return { ok: false, error: decided.error };
      if (decided.kind === "duplicate") {
        return { ok: true, report: decided.report, created: false };
      }
      const { priority, suspends, flag } = decided;
      const row: Row = {
        protocol: crypto.randomUUID().slice(0, 8).toUpperCase(),
        slug,
        reason,
        details,
        contact,
        status: "open",
        createdAt: now(),
        priority,
        suspends,
        ...(flag ? { flag } : {}),
        reporter,
        history: [],
      };
      rows.push(row);
      return { ok: true, report: publicReport(row), created: true };
    },
    async markAlerted(protocol) {
      const row = rows.find((r) => r.protocol === protocol);
      if (row) row.alertedAt = now();
    },
    async hidden() {
      return new Set(rows.filter(hides).map((r) => r.slug));
    },
    async queue() {
      return rows
        .filter((r) => r.status === "open" || r.status === "reviewing")
        .map(publicReport)
        .sort(byUrgency);
    },
    async decide(protocol, step, moderator, note = "") {
      const row = rows.find((r) => r.protocol === protocol);
      if (!row) return { ok: false, error: "unknown protocol" };
      if (note.length > MAX_NOTE) return { ok: false, error: "note too long" };
      const next = nextState(row, step, moderator, row.history);
      if (!next.ok) return next;
      row.status = next.status;
      row.history.push({ action: next.action, moderator: moderator.trim(), note, at: now() });
      return {
        ok: true,
        status: next.status,
        ...(next.action === "propose_restore" ? { awaitingSecond: true as const } : {}),
      };
    },
    async history(protocol) {
      return [...(rows.find((r) => r.protocol === protocol)?.history ?? [])];
    },
  };
}
