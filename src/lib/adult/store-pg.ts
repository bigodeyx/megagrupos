// Persistent store of reports, on plain PostgreSQL (db/adult/reports.sql). The rules are the same
// pure functions of the in-memory store.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import {
  byUrgency,
  MAX_NOTE,
  nextState,
  triage,
  validateReport,
  type HistoryEntry,
  type Report,
  type ReportStore,
} from "./reports.ts";

/** A database on another machine must be reached with a verified, encrypted connection. */
export function assertSafeDatabaseUrl(url: string): void {
  const { hostname, searchParams } = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (!local && !["require", "verify-full"].includes(searchParams.get("sslmode") ?? "")) {
    throw new Error("A remote adult report database needs sslmode=require or verify-full.");
  }
}

export async function initReportTables(pool: Pool): Promise<void> {
  for (const file of ["reports.sql", "roles.sql"]) {
    await pool.query(readFileSync(join(process.cwd(), "db/adult", file), "utf8"));
  }
}

type Row = Omit<Report, "createdAt" | "flag"> & {
  id: string;
  flag: Report["flag"] | null;
  created_at: Date;
  alerted_at: Date | null;
};

const COLUMNS =
  "id, protocol, slug, reason, status, priority, suspends, flag, created_at, alerted_at";
/** What the moderator reads. */
const SELECT = `SELECT ${COLUMNS}, details, contact FROM adult.reports`;
/** What the site reads: its database role cannot see the text nor the contact. */
const SAFE = `SELECT ${COLUMNS}, '' AS details, '' AS contact FROM adult.reports`;

const report = (row: Row): Report => ({
  protocol: row.protocol,
  slug: row.slug,
  reason: row.reason,
  details: row.details,
  contact: row.contact,
  status: row.status,
  priority: row.priority,
  suspends: row.suspends,
  ...(row.flag ? { flag: row.flag } : {}),
  createdAt: row.created_at.getTime(),
  ...(row.alerted_at ? { alertedAt: row.alerted_at.getTime() } : {}),
});

const historyOf = async (client: Pool | PoolClient, id: string): Promise<HistoryEntry[]> =>
  (
    await client.query(
      `SELECT action, moderator, note, created_at FROM adult.report_history
        WHERE report_id = $1 ORDER BY id`,
      [id],
    )
  ).rows.map(({ created_at, ...entry }) => ({ ...entry, at: (created_at as Date).getTime() }));

export function createPgStore(pool: Pool, known: (slug: string) => boolean): ReportStore {
  async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const value = await work(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    async file(input) {
      const checked = validateReport(input, known);
      if (!checked.ok) return checked;
      const { slug, reason, details, contact, reporter } = checked.value;
      return transaction(async (client) => {
        const hash = reporter ? Buffer.from(reporter) : null;
        let recent: Report[] = [];
        if (reporter) {
          // One report of an address at a time, so the limits cannot be raced.
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [reporter]);
          await client.query(
            `UPDATE adult.reports SET reporter_hash = NULL
              WHERE reporter_hash IS NOT NULL AND created_at < now() - interval '24 hours'`,
          );
          recent = (await client.query<Row>(`${SAFE} WHERE reporter_hash = $1`, [hash])).rows.map(
            report,
          );
        }
        const decided = triage({ slug, reason }, recent);
        if (decided.kind === "refused") return { ok: false, error: decided.error } as const;
        if (decided.kind === "duplicate") {
          return { ok: true, report: decided.report, created: false } as const;
        }
        const inserted = await client.query<Row>(
          `INSERT INTO adult.reports
             (protocol, slug, reason, details, contact, priority, suspends, flag, reporter_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING ${COLUMNS}, '' AS details, '' AS contact`,
          [
            crypto.randomUUID().slice(0, 8).toUpperCase(),
            slug,
            reason,
            details,
            contact,
            decided.priority,
            decided.suspends,
            decided.flag ?? null,
            hash,
          ],
        );
        return { ok: true, report: report(inserted.rows[0]!), created: true } as const;
      });
    },

    async markAlerted(protocol) {
      await pool.query("UPDATE adult.reports SET alerted_at = now() WHERE protocol = $1", [
        protocol,
      ]);
    },

    async hidden() {
      const result = await pool.query<{ slug: string }>(
        `SELECT DISTINCT slug FROM adult.reports
          WHERE status = 'actioned' OR (suspends AND status <> 'dismissed')`,
      );
      return new Set(result.rows.map((row) => row.slug));
    },

    async queue() {
      const result = await pool.query<Row>(`${SELECT} WHERE status IN ('open', 'reviewing')`);
      return result.rows.map(report).sort(byUrgency);
    },

    async decide(protocol, step, moderator, note = "") {
      if (note.length > MAX_NOTE) return { ok: false, error: "note too long" };
      return transaction(async (client) => {
        const row = (
          await client.query<Row>(`${SELECT} WHERE protocol = $1 FOR UPDATE`, [protocol])
        ).rows[0];
        if (!row) return { ok: false, error: "unknown protocol" } as const;
        const next = nextState(row, step, moderator, await historyOf(client, row.id));
        if (!next.ok) return next;
        await client.query("UPDATE adult.reports SET status = $2 WHERE id = $1", [
          row.id,
          next.status,
        ]);
        await client.query(
          `INSERT INTO adult.report_history (report_id, action, moderator, note)
           VALUES ($1, $2, $3, $4)`,
          [row.id, next.action, moderator.trim(), note],
        );
        return {
          ok: true,
          status: next.status,
          ...(next.action === "propose_restore" ? { awaitingSecond: true as const } : {}),
        } as const;
      });
    },

    async history(protocol) {
      const found = await pool.query<{ id: string }>(
        "SELECT id FROM adult.reports WHERE protocol = $1",
        [protocol],
      );
      return found.rows[0] ? historyOf(pool, found.rows[0].id) : [];
    },
  };
}
