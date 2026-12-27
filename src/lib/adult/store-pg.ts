// PostgreSQL store on the existing `reports` table, plus the experimental triage tables. TEST ENVIRONMENT ONLY: it refuses any database that is not a local disposable one.
// Moderator names here are not authenticated, so nothing is written to `moderation_events`: that
// trail only accepts authorised human decisions, which arrive with the administrative panel.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { ADULT_DEMO } from "./demo.ts";
import {
  byUrgency,
  MAX_NOTE,
  nextState,
  triage,
  validateReport,
  type HistoryEntry,
  type Report,
  type ReportReason,
  type ReportStore,
} from "./reports.ts";

const DISPOSABLE = /^megagrupos_test_[a-f0-9]{16}$/;

/** Reason stored in `reports`, whose closed list and legal holds already exist. */
const DB_REASON: Record<ReportReason, string> = {
  minor: "minors",
  intimate: "non_consensual_intimate",
  exploitation: "illegal",
  illegal: "illegal",
  copyright: "copyright",
  rating: "wrong_age_rating",
  other: "other",
};

export function assertTestDatabase(url: string): void {
  const { hostname, pathname } = new URL(url);
  if (!["localhost", "127.0.0.1"].includes(hostname) || !DISPOSABLE.test(pathname.slice(1))) {
    throw new Error("The adult report store only accepts a local disposable test database.");
  }
}

/** Creates the experimental tables and the fictitious communities (synthetic, never published). */
export async function prepareAdultTestDatabase(pool: Pool): Promise<void> {
  const name = (await pool.query("SELECT current_database() AS name")).rows[0].name as string;
  if (!DISPOSABLE.test(name)) throw new Error("Only a disposable test database may be prepared.");
  await pool.query(
    readFileSync(join(process.cwd(), "db/experimental/adult-report-triage.sql"), "utf8"),
  );
  for (const [index, record] of ADULT_DEMO.entries()) {
    const username = `ficticio_adulto_${String(index + 1).padStart(2, "0")}`;
    await pool.query(
      `INSERT INTO communities (type, slug, title, description, telegram_username,
         normalized_telegram_url, age_rating, is_synthetic)
       VALUES ($1, $2, $3, $4, $5, 'https://t.me/' || $5, 'adult', true)
       ON CONFLICT (slug) DO NOTHING`,
      [record.type, record.slug, record.title, record.description, username],
    );
  }
}

const SELECT = `SELECT t.protocol, c.slug, t.ui_reason AS reason, coalesce(r.details, '') AS details,
    coalesce(r.reporter_contact, '') AS contact, r.status, t.priority, t.suspends, t.flag,
    r.created_at, r.id, c.id AS community_id
  FROM reports r
  JOIN adult_report_triage t ON t.report_id = r.id
  JOIN communities c ON c.id = r.community_id`;

interface Row extends Omit<Report, "createdAt" | "flag"> {
  flag: Report["flag"] | null;
  created_at: Date;
  id: string;
  community_id: string;
}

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
});

const historyOf = async (client: Pool | PoolClient, id: string): Promise<HistoryEntry[]> =>
  (
    await client.query(
      `SELECT action, moderator, coalesce(note, '') AS note, created_at
         FROM adult_report_history WHERE report_id = $1 ORDER BY id`,
      [id],
    )
  ).rows.map(({ created_at, ...entry }) => ({ ...entry, at: (created_at as Date).getTime() }));

export function createPgStore(pool: Pool): ReportStore {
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
      const checked = validateReport(input, (slug) => ADULT_DEMO.some((c) => c.slug === slug));
      if (!checked.ok) return checked;
      const { slug, reason, details, contact, reporter } = checked.value;
      return transaction(async (client) => {
        const hash = Buffer.from(reporter);
        // One report of an address at a time, so the limits cannot be raced.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [reporter]);
        await client.query(
          `UPDATE adult_report_triage t SET reporter_hash = NULL FROM reports r
            WHERE r.id = t.report_id AND t.reporter_hash IS NOT NULL
              AND r.created_at < now() - interval '24 hours'`,
        );
        const recent = (
          await client.query<Row>(`${SELECT} WHERE t.reporter_hash = $1`, [hash])
        ).rows.map(report);
        const decided = triage({ slug, reason }, recent);
        if (decided.kind === "refused") return { ok: false, error: decided.error } as const;
        if (decided.kind === "duplicate") return { ok: true, report: decided.report } as const;
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO reports (community_id, reason, details, reporter_contact)
           SELECT id, $2, nullif($3, ''), nullif($4, '') FROM communities
            WHERE slug = $1 AND age_rating = 'adult' AND is_synthetic
           RETURNING id`,
          [slug, DB_REASON[reason], details, contact],
        );
        const id = inserted.rows[0]?.id;
        if (!id) return { ok: false, error: "Escolha uma ficha da lista." } as const;
        const protocol = crypto.randomUUID().slice(0, 8).toUpperCase();
        await client.query(
          `INSERT INTO adult_report_triage
             (report_id, protocol, ui_reason, priority, suspends, flag, reporter_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, protocol, reason, decided.priority, decided.suspends, decided.flag ?? null, hash],
        );
        const row = (await client.query<Row>(`${SELECT} WHERE r.id = $1`, [id])).rows[0]!;
        return { ok: true, report: report(row) } as const;
      });
    },

    async hidden() {
      const result = await pool.query<{ slug: string }>(
        `SELECT DISTINCT c.slug FROM reports r
           JOIN adult_report_triage t ON t.report_id = r.id
           JOIN communities c ON c.id = r.community_id
          WHERE r.status = 'actioned' OR (t.suspends AND r.status <> 'dismissed')`,
      );
      return new Set(result.rows.map((row) => row.slug));
    },

    async queue() {
      const result = await pool.query<Row>(`${SELECT} WHERE r.status IN ('open', 'reviewing')`);
      return result.rows.map(report).sort(byUrgency);
    },

    async decide(protocol, step, moderator, note = "") {
      if (note.length > MAX_NOTE) return { ok: false, error: "note too long" };
      return transaction(async (client) => {
        const row = (
          await client.query<Row>(`${SELECT} WHERE t.protocol = $1 FOR UPDATE OF r`, [protocol])
        ).rows[0];
        if (!row) return { ok: false, error: "unknown protocol" } as const;
        const next = nextState(row, step, moderator, await historyOf(client, row.id));
        if (!next.ok) return next;
        if (next.status !== row.status) {
          await client.query(
            `UPDATE reports SET status = $2, updated_at = now(),
               resolved_at = CASE WHEN $2 IN ('actioned', 'dismissed') THEN now() END
             WHERE id = $1`,
            [row.id, next.status],
          );
        }
        await client.query(
          `INSERT INTO adult_report_history (report_id, action, moderator, note)
           VALUES ($1, $2, $3, nullif($4, ''))`,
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
      const found = await pool.query<{ report_id: string }>(
        "SELECT report_id FROM adult_report_triage WHERE protocol = $1",
        [protocol],
      );
      return found.rows[0] ? historyOf(pool, found.rows[0].report_id) : [];
    },
  };
}
