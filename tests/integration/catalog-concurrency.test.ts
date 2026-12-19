import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { runMigrations } from "../../src/db/migrate.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

// Concurrency guarantees, tested with real, separate connections. Ordering is coordinated by
// observing the server (pg_stat_activity), never by sleeping for a guessed time: a statement is
// "in flight" once the server reports its backend waiting on a lock.
let disposable: DisposableDatabase;
beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});

let counter = 0;
const unique = () => `c${String(++counter).padStart(5, "0")}`;

interface Session {
  client: PoolClient;
  pid: number;
}

async function open(): Promise<Session> {
  const client = await disposable.pool.connect();
  await client.query("BEGIN");
  const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return { client, pid: Number(result.rows[0]?.pid) };
}

async function close(...sessions: Session[]): Promise<void> {
  for (const session of sessions) {
    await session.client.query("ROLLBACK").catch(() => undefined);
    session.client.release();
  }
}

async function waitUntilBlocked(pid: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await disposable.pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
      [pid],
    );
    if ((result.rowCount ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Backend ${pid} never blocked on a lock.`);
}

interface Outcome {
  code?: string;
  constraint?: string;
}
/** Starts a statement and captures how it ends, without awaiting it. */
function start(session: Session, sql: string, params: unknown[] = []): Promise<Outcome | null> {
  return session.client.query(sql, params).then(
    () => null,
    (error: Outcome) => ({ code: error.code, constraint: error.constraint }),
  );
}

async function one(sql: string, params: unknown[] = []): Promise<Record<string, unknown>> {
  const result = await disposable.pool.query(sql, params);
  return result.rows[0] as Record<string, unknown>;
}

async function category(parent: unknown = null) {
  const name = unique();
  return one(
    "INSERT INTO categories (slug, name, age_scope, parent_id) VALUES ($1, $1, 'general', $2) RETURNING *",
    [`cat-${name}`, parent],
  );
}

async function community(status = "pending") {
  const name = unique();
  return one(
    `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic, status, published_at, age_rating_reviewed_at)
     VALUES ('group', $1, 'Comunidade de teste', $2, 'https://t.me/' || $2, false, $3,
             CASE WHEN $3 = 'published' THEN now() END, CASE WHEN $3 = 'published' THEN now() END) RETURNING *`,
    [`com-${name}`, `user_${name}`, status],
  );
}

const addLink = (cid: unknown, catId: unknown, primary: boolean) =>
  disposable.pool.query(
    "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'general', $3)",
    [cid, catId, primary],
  );

// One statement: the UPDATE creates the pending change and the event in the same statement
// consumes it, as the mandatory-event mechanism requires (docs 14.3).
const PUBLISH = `WITH changed AS (
  UPDATE communities SET status = 'published', published_at = now(), age_rating_reviewed_at = now()
  WHERE id = $1 RETURNING id
) INSERT INTO moderation_events (community_id, action, from_value, to_value)
  SELECT id, 'approve', 'pending', 'published' FROM changed`;

async function assertNoBrokenPublishedCommunity(id: unknown): Promise<void> {
  const row = await one(
    `SELECT c.status, (SELECT count(*)::int FROM community_categories x WHERE x.community_id = c.id AND x.is_primary) AS primaries
     FROM communities c WHERE c.id = $1`,
    [id],
  );
  if (row.status === "published") expect(row.primaries).toBe(1);
}

describe("exactly one primary category under concurrency", () => {
  it("a swap that races with deleting its target never leaves zero primaries", async () => {
    const [first, second] = [await category(), await category()];
    const c = await community();
    await addLink(c.id, first.id, true);
    await addLink(c.id, second.id, false);
    await disposable.pool.query(PUBLISH, [c.id]);

    const deleter = await open();
    const swapper = await open();
    try {
      await deleter.client.query(
        "DELETE FROM community_categories WHERE community_id = $1 AND category_id = $2",
        [c.id, second.id],
      );
      await swapper.client.query(
        "UPDATE community_categories SET is_primary = false WHERE community_id = $1 AND category_id = $2",
        [c.id, first.id],
      );
      // The promotion waits for the row the other transaction deleted.
      const promotion = start(
        swapper,
        "UPDATE community_categories SET is_primary = true WHERE community_id = $1 AND category_id = $2",
        [c.id, second.id],
      );
      await waitUntilBlocked(swapper.pid);
      expect(await start(deleter, "COMMIT")).toBeNull();
      expect(await promotion).toBeNull(); // updates zero rows: the target is gone
      const commit = await start(swapper, "COMMIT");
      expect(commit?.code).toBe("23514");
      expect(commit?.constraint).toBe("communities_published_one_primary_category");
    } finally {
      await close(deleter, swapper);
    }
    expect(
      (
        await one(
          "SELECT count(*)::int AS n FROM community_categories WHERE community_id = $1 AND is_primary",
          [c.id],
        )
      ).n,
    ).toBe(1);
    await assertNoBrokenPublishedCommunity(c.id);
  });

  it("publishing races with unlinking the primary: exactly one side loses (publisher commits first)", async () => {
    const cat = await category();
    const c = await community();
    await addLink(c.id, cat.id, true);
    const publisher = await open();
    const unlinker = await open();
    try {
      await publisher.client.query(PUBLISH, [c.id]);
      await unlinker.client.query("DELETE FROM community_categories WHERE community_id = $1", [
        c.id,
      ]);
      const results = [await start(publisher, "COMMIT"), await start(unlinker, "COMMIT")];
      expect(results.filter((r) => r !== null)).toHaveLength(1);
      expect(results[1]?.code).toBe("23514");
    } finally {
      await close(publisher, unlinker);
    }
    await assertNoBrokenPublishedCommunity(c.id);
  });

  it("publishing races with unlinking the primary: the unlinker's commit is already waiting", async () => {
    const cat = await category();
    const c = await community();
    await addLink(c.id, cat.id, true);
    const publisher = await open();
    const unlinker = await open();
    try {
      await publisher.client.query(PUBLISH, [c.id]);
      await unlinker.client.query("DELETE FROM community_categories WHERE community_id = $1", [
        c.id,
      ]);
      const unlinkCommit = start(unlinker, "COMMIT"); // waits for the community row lock
      await waitUntilBlocked(unlinker.pid);
      expect(await start(publisher, "COMMIT")).toBeNull();
      expect((await unlinkCommit)?.code).toBe("23514");
    } finally {
      await close(publisher, unlinker);
    }
    await assertNoBrokenPublishedCommunity(c.id);
    expect((await one("SELECT status FROM communities WHERE id = $1", [c.id])).status).toBe(
      "published",
    );
  });
});

describe("slugs under concurrency", () => {
  it("a rename racing with a new community that wants the old slug: the newcomer is refused", async () => {
    const c = await community();
    const renamer = await open();
    const newcomer = await open();
    try {
      await renamer.client.query("UPDATE communities SET slug = $1 WHERE id = $2", [
        `novo-${unique()}`,
        c.id,
      ]);
      const insert = start(
        newcomer,
        `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic)
         VALUES ('group', $1, 'x', $2, 'https://t.me/' || $2, true)`,
        [c.slug, `user_${unique()}`],
      );
      await waitUntilBlocked(newcomer.pid);
      expect(await start(renamer, "COMMIT")).toBeNull();
      expect((await insert)?.constraint).toBe("communities_slug_was_used");
    } finally {
      await close(renamer, newcomer);
    }
    expect(
      (await one("SELECT count(*)::int AS n FROM communities WHERE slug = $1", [c.slug])).n,
    ).toBe(0);
  });

  it("two inserts of the same new slug: the second fails once the first commits", async () => {
    const slug = `corrida-${unique()}`;
    const [first, second] = [await open(), await open()];
    const insert = (s: Session) =>
      start(
        s,
        `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic)
         VALUES ('group', $1, 'x', $2, 'https://t.me/' || $2, true)`,
        [slug, `user_${unique()}`],
      );
    try {
      expect(await insert(first)).toBeNull();
      const pending = insert(second);
      await waitUntilBlocked(second.pid);
      expect(await start(first, "COMMIT")).toBeNull();
      expect((await pending)?.code).toBe("23505");
    } finally {
      await close(first, second);
    }
    expect(
      (await one("SELECT count(*)::int AS n FROM communities WHERE slug = $1", [slug])).n,
    ).toBe(1);
  });

  it("a redirect racing with a community that just took the slug: the redirect is refused", async () => {
    const owner = await community();
    const slug = `vivo-${unique()}`;
    const [creator, recorder] = [await open(), await open()];
    try {
      await creator.client.query(
        `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic)
         VALUES ('group', $1, 'x', $2, 'https://t.me/' || $2, true)`,
        [slug, `user_${unique()}`],
      );
      const redirect = start(
        recorder,
        "INSERT INTO slug_redirects (entity_type, community_id, old_slug) VALUES ('community', $1, $2)",
        [owner.id, slug],
      );
      await waitUntilBlocked(recorder.pid);
      expect(await start(creator, "COMMIT")).toBeNull();
      expect((await redirect)?.constraint).toBe("slug_redirects_slug_is_live");
    } finally {
      await close(creator, recorder);
    }
  });
});

describe("category depth under concurrency", () => {
  it("two moves that would jointly build a third level: the second is refused", async () => {
    const [r1, r2, r3] = [await category(), await category(), await category()];
    const [a, b] = [await open(), await open()];
    try {
      expect(
        await start(a, "UPDATE categories SET parent_id = $1 WHERE id = $2", [r1.id, r2.id]),
      ).toBeNull();
      const second = start(b, "UPDATE categories SET parent_id = $1 WHERE id = $2", [r3.id, r1.id]);
      await waitUntilBlocked(b.pid);
      expect(await start(a, "COMMIT")).toBeNull();
      expect((await second)?.constraint).toBe("categories_max_depth");
    } finally {
      await close(a, b);
    }
    const depth = await one(
      "SELECT count(*)::int AS n FROM categories c JOIN categories p ON p.id = c.parent_id WHERE p.parent_id IS NOT NULL",
    );
    expect(depth.n).toBe(0);
  });
});
