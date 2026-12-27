// PostgreSQL store on the existing `reports` table, with the proposed migration 0015. TEST ENVIRONMENT ONLY: it refuses any database that is not a local disposable one.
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
  validateReport,
  type HistoryEntry,
  type Report,
  type ReportStore,
} from "./reports.ts";

const DISPOSABLE = /^megagrupos_test_[a-f0-9]{16}$/;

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
  const ready = await pool.query("SELECT to_regclass('adult_report_triage') IS NOT NULL AS yes");
  if (!ready.rows[0].yes) {
    for (const file of [
      "proposals/0015_adult_report_triage.sql",
      "experimental/adult-report-history.sql",
    ]) {
      await pool.query(readFileSync(join(process.cwd(), "db", file), "utf8"));
    }
  }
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
      // The limits live in the database function of the proposed migration.
      const sent = (
        await pool.query<{ out_protocol: string | null; out_refused: boolean }>(
          "SELECT * FROM adult_file_report($1, $2, $3, $4, $5)",
          [slug, reason, details, contact, reporter ? Buffer.from(reporter) : null],
        )
      ).rows[0]!;
      if (sent.out_refused) {
        return { ok: false, error: "Limite diário atingido. Envie o pedido por e-mail." };
      }
      const row = (await pool.query<Row>(`${SELECT} WHERE t.protocol = $1`, [sent.out_protocol]))
        .rows[0]!;
      return { ok: true, report: report(row) };
    },

    async hidden() {
      const result = await pool.query<{ slug: string }>(
        "SELECT slug FROM adult_hidden_communities",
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
