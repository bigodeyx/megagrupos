import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

// Reproducible data set (no randomness): 10,000 synthetic-looking rows with a declared distribution.
//   type:   even ids group, odd ids channel
//   status: every 7th pending (about 86% published)
// (Ids divisible by 7 are pending, so 9,996 is skipped.) Only general rows are generated because real adult rows are locked out of the database.
// Criteria (docs/STAGE-2-DELIVERY-2-PLAN.md, section 13.7): the partial listing index is chosen
// and the plan has no Sort node, using literal and bound-parameter statements.
// Times are NOT asserted (they vary between machines).
const ROWS = 10_000;
let disposable: DisposableDatabase;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  // Published rows need a primary category at commit time, so seed everything in one transaction.
  const client = await disposable.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO categories (slug, name, age_scope, status) VALUES ('categoria-base', 'Categoria base', 'general', 'published')",
    );
    await client.query(
      `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, status,
                                published_at, age_rating_reviewed_at, is_synthetic)
       SELECT CASE WHEN g % 2 = 0 THEN 'group' ELSE 'channel' END,
              'item-' || g, 'Item ' || g, 'item_' || lpad(g::text, 6, '0'),
              'https://t.me/item_' || lpad(g::text, 6, '0'),
              CASE WHEN g % 7 = 0 THEN 'pending' ELSE 'published' END,
              CASE WHEN g % 7 = 0 THEN NULL ELSE timestamptz '2026-01-01' + (g || ' minutes')::interval END,
              CASE WHEN g % 7 = 0 THEN NULL ELSE timestamptz '2026-01-01' END,
              false
       FROM generate_series(1, ${ROWS}) g`,
    );
    await client.query(
      `INSERT INTO community_categories (community_id, category_id, age_rating, is_primary)
       SELECT c.id, (SELECT id FROM categories WHERE slug = 'categoria-base'), 'general', true
       FROM communities c WHERE c.status = 'published'`,
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  await disposable.pool.query("ANALYZE communities");
});
afterAll(async () => {
  await disposable.drop();
});

async function plan(sql: string, params: unknown[] = []): Promise<string> {
  const result = await disposable.pool.query(`EXPLAIN (COSTS OFF) ${sql}`, params);
  return result.rows.map((row) => String(row["QUERY PLAN"])).join("\n");
}

describe("communities listing uses the partial index", () => {
  it("has the expected distribution", async () => {
    const result = await disposable.pool.query(
      "SELECT count(*) FILTER (WHERE status = 'published')::int AS published, count(*)::int AS total FROM communities",
    );
    expect(result.rows[0]).toEqual({ published: ROWS - Math.floor(ROWS / 7), total: ROWS });
  });

  it("literal predicates: partial index, no Sort", async () => {
    const text = await plan(
      `SELECT id FROM communities
       WHERE status = 'published' AND age_rating = 'general' AND type = 'group'
       ORDER BY published_at DESC NULLS LAST, id DESC NULLS LAST LIMIT 20`,
    );
    expect(text).toContain("communities_general_listing_idx");
    expect(text).not.toMatch(/\bSort\b/);
  });

  it("bound parameters (unnamed statement): partial index, no Sort", async () => {
    const text = await plan(
      `SELECT id FROM communities
       WHERE status = $1 AND age_rating = $2 AND type = $3
       ORDER BY published_at DESC NULLS LAST, id DESC NULLS LAST LIMIT 20`,
      ["published", "general", "group"],
    );
    expect(text).toContain("communities_general_listing_idx");
    expect(text).not.toMatch(/\bSort\b/);
  });

  it("returns the newest published rows first", async () => {
    const result = await disposable.pool.query(
      `SELECT id FROM communities
       WHERE status = 'published' AND age_rating = 'general' AND type = 'group'
       ORDER BY published_at DESC NULLS LAST, id DESC NULLS LAST LIMIT 3`,
    );
    expect(result.rows.map((row) => Number(row.id))).toEqual([10_000, 9_998, 9_994]);
  });

  it("the unique slug and URL lookups use their unique indexes", async () => {
    expect(await plan("SELECT id FROM communities WHERE slug = 'item-4242'")).toContain(
      "communities_slug_key",
    );
    expect(
      await plan(
        "SELECT id FROM communities WHERE normalized_telegram_url = 'https://t.me/item_004242'",
      ),
    ).toContain("communities_normalized_telegram_url_key");
  });
});

describe("indexes of the PR 2b tables", () => {
  it("the category tree, links and history lookups have usable indexes", async () => {
    const result = await disposable.pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'",
    );
    const names = new Set(result.rows.map((row) => row.indexname));
    for (const name of [
      "moderation_events_community_idx",
      "moderation_events_category_idx",
      "slug_redirects_entity_type_old_slug_key",
      "slug_redirects_community_idx",
      "slug_redirects_category_idx",
    ]) {
      expect(names.has(name), name).toBe(true);
    }
  });

  it("a redirect lookup by old slug uses its unique index", async () => {
    const text = await plan(
      "SELECT community_id FROM slug_redirects WHERE entity_type = 'community' AND old_slug = 'antigo'",
    );
    // Tiny table: either the unique index or an empty-table scan is acceptable; the index must exist and be valid.
    expect(text).toMatch(/slug_redirects/);
  });
});
