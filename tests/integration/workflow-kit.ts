import type { Pool, PoolClient } from "pg";

/**
 * Shared helpers for the workflow integration tests (PR 3b). Everything is synthetic. Tests use
 * one disposable database per file, and moderation history is append-only, so tests never clean
 * up: each creates fresh, uniquely named fixtures.
 */
export type Row = Record<string, unknown>;

export interface Outcome {
  code?: string;
  constraint?: string;
}

export interface Session {
  client: PoolClient;
  pid: number;
}

export function createKit(getPool: () => Pool, prefix: string) {
  let counter = 0;
  const unique = () => `${prefix}${String(++counter).padStart(5, "0")}`;

  async function one(sql: string, params: unknown[] = []): Promise<Row> {
    const result = await getPool().query(sql, params);
    return result.rows[0] as Row;
  }

  async function outcome(run: Promise<unknown>): Promise<Outcome | null> {
    try {
      await run;
      return null;
    } catch (error) {
      const { code, constraint } = error as Outcome;
      return { code, constraint };
    }
  }

  async function category(scope = "general"): Promise<Row> {
    const name = unique();
    return one("INSERT INTO categories (slug, name, age_scope) VALUES ($1, $1, $2) RETURNING *", [
      `cat-${name}`,
      scope,
    ]);
  }

  /** A synthetic pending community (synthetic rows may be adult, never published). */
  async function community(
    overrides: { rating?: string; status?: string; synthetic?: boolean; url?: string } = {},
  ): Promise<Row> {
    const name = unique();
    const username = overrides.url ?? `user_${name}`;
    return one(
      `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, age_rating, is_synthetic, status)
       VALUES ('group', $1, 'Comunidade de teste', $2, 'https://t.me/' || $2, $3, $4, $5) RETURNING *`,
      [
        `com-${name}`,
        username,
        overrides.rating ?? "general",
        overrides.synthetic ?? true,
        overrides.status ?? "pending",
      ],
    );
  }

  /** A real (non-synthetic) general community born published, with its single primary category. */
  async function publishedCommunity(): Promise<Row> {
    const name = unique();
    const cat = await category();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const created = await client.query(
        `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic, status, published_at, age_rating_reviewed_at)
         VALUES ('group', $1, 'Comunidade de teste', $2, 'https://t.me/' || $2, false, 'published', now(), now()) RETURNING *`,
        [`com-${name}`, `user_${name}`],
      );
      await client.query(
        "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'general', true)",
        [(created.rows[0] as Row).id, cat.id],
      );
      await client.query("COMMIT");
      return created.rows[0] as Row;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** Runs statements in one transaction; resolves with the first error (statement or COMMIT). */
  async function tx(
    statements: [string, unknown[]?][],
    isolation = "READ COMMITTED",
  ): Promise<Outcome | null> {
    const client = await getPool().connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      for (const [sql, params] of statements) await client.query(sql, params);
      await client.query("COMMIT");
      return null;
    } catch (error) {
      await client.query("ROLLBACK");
      const { code, constraint } = error as Outcome;
      return { code, constraint };
    } finally {
      client.release();
    }
  }

  async function open(isolation = "READ COMMITTED"): Promise<Session> {
    const client = await getPool().connect();
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    return { client, pid: Number(result.rows[0]?.pid) };
  }

  async function close(...sessions: Session[]): Promise<void> {
    for (const session of sessions) {
      await session.client.query("ROLLBACK").catch(() => undefined);
      session.client.release();
    }
  }

  /** Waits until the server reports the backend blocked on a lock (never a guessed sleep). */
  async function waitUntilBlocked(pid: number): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const result = await getPool().query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
        [pid],
      );
      if ((result.rowCount ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Backend ${pid} never blocked on a lock.`);
  }

  function start(session: Session, sql: string, params: unknown[] = []): Promise<Outcome | null> {
    return outcome(session.client.query(sql, params));
  }

  const events = async (communityId: unknown): Promise<Row[]> =>
    (
      await getPool().query(
        "SELECT action, from_value, to_value FROM moderation_events WHERE community_id = $1 ORDER BY id",
        [communityId],
      )
    ).rows as Row[];

  /** Rows still waiting for their event: must be zero whenever no transaction is open. */
  const pendingCount = async (): Promise<number> =>
    Number(
      (await one("SELECT count(*)::int AS n FROM community_change_pending WHERE NOT matched")).n,
    );

  /** All rows of one community (settled rows of earlier transactions stay, inert, until replaced). */
  const pendingRowsFor = async (communityId: unknown): Promise<number> =>
    Number(
      (
        await one(
          "SELECT count(*)::int AS n FROM community_change_pending WHERE community_id = $1",
          [communityId],
        )
      ).n,
    );

  return {
    unique,
    one,
    outcome,
    category,
    community,
    publishedCommunity,
    tx,
    open,
    close,
    waitUntilBlocked,
    start,
    events,
    pendingCount,
    pendingRowsFor,
  };
}

/** SQL for the mandatory pairs: a status or age-rating change and its event. */
export const setStatus = (to: string, extra = "") =>
  `UPDATE communities SET status = '${to}'${extra} WHERE id = $1`;
export const setAge = (to: string) => `UPDATE communities SET age_rating = '${to}' WHERE id = $1`;
