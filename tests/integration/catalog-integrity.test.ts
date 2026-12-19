import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import type { PoolClient } from "pg";

// One disposable database for the file. moderation_events and slug_redirects are append-only,
// so tests never clean up: every test creates fresh, uniquely named synthetic fixtures.
let disposable: DisposableDatabase;
beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});

let counter = 0;
const unique = () => `x${String(++counter).padStart(5, "0")}`;
type Row = Record<string, unknown>;

async function one(sql: string, params: unknown[] = []): Promise<Row> {
  const result = await disposable.pool.query(sql, params);
  return result.rows[0] as Row;
}

async function category(scope = "general", parent: unknown = null): Promise<Row> {
  const name = unique();
  return one(
    "INSERT INTO categories (slug, name, age_scope, parent_id) VALUES ($1, $1, $2, $3) RETURNING *",
    [`cat-${name}`, scope, parent],
  );
}

async function community(overrides: { rating?: string; synthetic?: boolean; slug?: string } = {}) {
  const name = unique();
  return one(
    `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, age_rating, is_synthetic)
     VALUES ('group', $1, 'Comunidade de teste', $2, 'https://t.me/' || $2, $3, $4) RETURNING *`,
    [
      overrides.slug ?? `com-${name}`,
      `user_${name}`,
      overrides.rating ?? "general",
      overrides.synthetic ?? true,
    ],
  );
}

async function sqlState(run: Promise<unknown>): Promise<string | null> {
  try {
    await run;
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}
async function constraintOf(run: Promise<unknown>): Promise<string | undefined> {
  try {
    await run;
  } catch (error) {
    return (error as { constraint?: string }).constraint;
  }
  return undefined;
}

const link = (cid: unknown, catId: unknown, rating: string, primary = false) =>
  disposable.pool.query(
    "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, $3, $4)",
    [cid, catId, rating, primary],
  );

// Status and age-rating changes need their moderation event (docs 14.3): one statement does both.
const eventFor = (action: string, from: string, to: string) =>
  `INSERT INTO moderation_events (community_id, action, from_value, to_value)
   SELECT id, '${action}', '${from}', '${to}' FROM changed`;
const PUBLISH = `WITH changed AS (
  UPDATE communities SET status = 'published', published_at = now(), age_rating_reviewed_at = now(), is_synthetic = false
  WHERE id = $1 RETURNING id
) ${eventFor("approve", "pending", "published")}`;
const RECLASSIFY_ADULT = `WITH changed AS (UPDATE communities SET age_rating = 'adult' WHERE id = $1 RETURNING id)
${eventFor("reclassify_age", "general", "adult")}`;
const ARCHIVE = `WITH changed AS (UPDATE communities SET status = 'archived' WHERE id = $1 RETURNING id)
${eventFor("archive", "published", "archived")}`;

/** Runs statements in one transaction; resolves with the SQLSTATE of COMMIT or of a statement. */
async function inTransaction(statements: [string, unknown[]?][]): Promise<string | null> {
  const client = await disposable.pool.connect();
  try {
    await client.query("BEGIN");
    for (const [sql, params] of statements) await client.query(sql, params);
    await client.query("COMMIT");
    return null;
  } catch (error) {
    await client.query("ROLLBACK");
    return (error as { code?: string }).code ?? "unknown";
  } finally {
    client.release();
  }
}

describe("deferrable age-scope keys and reclassification", () => {
  it("marks both composite keys DEFERRABLE INITIALLY DEFERRED", async () => {
    const result = await disposable.pool.query(
      `SELECT conname, condeferrable, condeferred FROM pg_constraint
       WHERE conname IN ('community_categories_community_fk', 'community_categories_category_fk')
       ORDER BY conname`,
    );
    expect(result.rows).toEqual([
      { conname: "community_categories_category_fk", condeferrable: true, condeferred: true },
      { conname: "community_categories_community_fk", condeferrable: true, condeferred: true },
    ]);
  });

  it("reclassifies and swaps categories in one transaction", async () => {
    const general = await category("general");
    const adult = await category("adult");
    const c = await community({ synthetic: true });
    await link(c.id, general.id, "general", true);
    const state = await inTransaction([
      ["DELETE FROM community_categories WHERE community_id = $1", [c.id]],
      [RECLASSIFY_ADULT, [c.id]],
      [
        "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'adult', true)",
        [c.id, adult.id],
      ],
    ]);
    expect(state).toBeNull();
    const after = await one(
      "SELECT c.age_rating AS community, cc.age_rating AS link FROM communities c JOIN community_categories cc ON cc.community_id = c.id WHERE c.id = $1",
      [c.id],
    );
    expect(after).toEqual({ community: "adult", link: "adult" });
  });

  it("rejects, at commit, a reclassification that leaves the old links in place", async () => {
    const general = await category("general");
    const c = await community({ synthetic: true });
    await link(c.id, general.id, "general");
    expect(await inTransaction([[RECLASSIFY_ADULT, [c.id]]])).toBe("23503");
    expect((await one("SELECT age_rating FROM communities WHERE id = $1", [c.id])).age_rating).toBe(
      "general",
    );
  });

  it("rejects, at commit, a link that crosses the scope even when the transaction looked fine mid-way", async () => {
    const adult = await category("adult");
    const c = await community({ synthetic: true });
    expect(
      await inTransaction([
        [
          "INSERT INTO community_categories (community_id, category_id, age_rating) VALUES ($1, $2, 'general')",
          [c.id, adult.id],
        ],
      ]),
    ).toBe("23503");
  });

  it("never lets a real community become adult, even inside a coherent swap", async () => {
    const adult = await category("adult");
    const general = await category("general");
    const c = await community({ synthetic: false });
    await link(c.id, general.id, "general", true);
    expect(
      await inTransaction([
        ["DELETE FROM community_categories WHERE community_id = $1", [c.id]],
        [RECLASSIFY_ADULT, [c.id]],
        [
          "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'adult', true)",
          [c.id, adult.id],
        ],
      ]),
    ).toBe("23514");
  });
});

describe("exactly one primary category for published communities", () => {
  it("publishes with one primary, in either statement order within the transaction", async () => {
    const cat = await category();
    const a = await community();
    await link(a.id, cat.id, "general", true);
    expect(await inTransaction([[PUBLISH, [a.id]]])).toBeNull();

    const b = await community();
    expect(
      await inTransaction([
        [PUBLISH, [b.id]],
        [
          "INSERT INTO community_categories (community_id, category_id, age_rating, is_primary) VALUES ($1, $2, 'general', true)",
          [b.id, cat.id],
        ],
      ]),
    ).toBeNull();
  });

  it("rejects publishing with no category, or only non-primary categories", async () => {
    const cat = await category();
    const none = await community();
    expect(await constraintOf(disposable.pool.query(PUBLISH, [none.id]))).toBe(
      "communities_published_one_primary_category",
    );
    const nonPrimary = await community();
    await link(nonPrimary.id, cat.id, "general", false);
    expect(await sqlState(disposable.pool.query(PUBLISH, [nonPrimary.id]))).toBe("23514");
    expect(
      (await one("SELECT status FROM communities WHERE id = $1", [nonPrimary.id])).status,
    ).toBe("pending");
  });

  it("protects a published community from losing or demoting its only primary", async () => {
    const [first, second] = [await category(), await category()];
    const c = await community();
    await link(c.id, first.id, "general", true);
    await link(c.id, second.id, "general", false);
    await disposable.pool.query(PUBLISH, [c.id]);
    expect(
      await sqlState(
        disposable.pool.query(
          "DELETE FROM community_categories WHERE community_id = $1 AND is_primary",
          [c.id],
        ),
      ),
    ).toBe("23514");
    expect(
      await sqlState(
        disposable.pool.query(
          "UPDATE community_categories SET is_primary = false WHERE community_id = $1 AND category_id = $2",
          [c.id, first.id],
        ),
      ),
    ).toBe("23514");
    // moving the primary flag inside one transaction is fine
    expect(
      await inTransaction([
        [
          "UPDATE community_categories SET is_primary = false WHERE community_id = $1 AND category_id = $2",
          [c.id, first.id],
        ],
        [
          "UPDATE community_categories SET is_primary = true WHERE community_id = $1 AND category_id = $2",
          [c.id, second.id],
        ],
      ]),
    ).toBeNull();
  });

  it("does not constrain communities that are not published", async () => {
    const cat = await category();
    const c = await community();
    await link(c.id, cat.id, "general", false);
    await disposable.pool.query("DELETE FROM community_categories WHERE community_id = $1", [c.id]);
  });

  it("allows deleting a published community together with its links", async () => {
    const cat = await category();
    // Born published, so it has no moderation history (history would block the delete).
    const name = unique();
    expect(
      await inTransaction([
        [
          `INSERT INTO communities (type, slug, title, telegram_username, normalized_telegram_url, is_synthetic, status, published_at, age_rating_reviewed_at)
           VALUES ('group', $1, 'Comunidade de teste', $2, 'https://t.me/' || $2, false, 'published', now(), now())`,
          [`com-${name}`, `user_${name}`],
        ],
        [
          `INSERT INTO community_categories (community_id, category_id, age_rating, is_primary)
           SELECT id, $2, 'general', true FROM communities WHERE slug = $1`,
          [`com-${name}`, cat.id],
        ],
      ]),
    ).toBeNull();
    const c = await one("SELECT id FROM communities WHERE slug = $1", [`com-${name}`]);
    await disposable.pool.query("DELETE FROM communities WHERE id = $1", [c.id]);
  });

  it("unpublishing then removing the primary is allowed", async () => {
    const cat = await category();
    const c = await community();
    await link(c.id, cat.id, "general", true);
    await disposable.pool.query(PUBLISH, [c.id]);
    expect(
      await inTransaction([
        [ARCHIVE, [c.id]],
        ["DELETE FROM community_categories WHERE community_id = $1", [c.id]],
      ]),
    ).toBeNull();
  });
});

describe("updated_at is maintained by the database", () => {
  // Timestamps are read as text (microsecond precision, no JS Date rounding) and compared by
  // PostgreSQL itself, so the test does not depend on the wall clock or on sleeping.
  async function stamp(table: "communities" | "categories", id: unknown): Promise<string> {
    const row = await one(`SELECT updated_at::text AS value FROM ${table} WHERE id = $1`, [id]);
    return row.value as string;
  }
  async function isLater(later: string, earlier: string): Promise<boolean> {
    const row = await one("SELECT $1::timestamptz > $2::timestamptz AS later", [later, earlier]);
    return row.later as boolean;
  }

  it("changes on a real update of communities and categories, and not on a no-op", async () => {
    const c = await community();
    const before = await stamp("communities", c.id);
    await disposable.pool.query("UPDATE communities SET title = 'Outro titulo' WHERE id = $1", [
      c.id,
    ]);
    const changed = await stamp("communities", c.id);
    expect(await isLater(changed, before)).toBe(true);

    await disposable.pool.query("UPDATE communities SET title = 'Outro titulo' WHERE id = $1", [
      c.id,
    ]);
    expect(await stamp("communities", c.id)).toBe(changed);

    const cat = await category();
    const catBefore = await stamp("categories", cat.id);
    await disposable.pool.query("UPDATE categories SET name = 'Novo nome' WHERE id = $1", [cat.id]);
    const catAfter = await stamp("categories", cat.id);
    expect(await isLater(catAfter, catBefore)).toBe(true);

    await disposable.pool.query("UPDATE categories SET name = 'Novo nome' WHERE id = $1", [cat.id]);
    expect(await stamp("categories", cat.id)).toBe(catAfter);
  });

  it("cannot be forged by the client", async () => {
    const c = await community();
    const before = await stamp("communities", c.id);
    await disposable.pool.query(
      "UPDATE communities SET title = 'x', updated_at = '2000-01-01' WHERE id = $1",
      [c.id],
    );
    const got = await stamp("communities", c.id);
    expect(await isLater(got, before)).toBe(true);
    const forged = await one("SELECT $1::timestamptz < '2020-01-01'::timestamptz AS old", [got]);
    expect(forged.old).toBe(false);
  });
});

describe("category depth", () => {
  it("allows two levels and rejects a third", async () => {
    const root = await category();
    const child = await category("general", root.id);
    expect(await constraintOf(category("general", child.id))).toBe("categories_max_depth");
  });

  it("rejects making a category with children a subcategory, and re-parenting under a child", async () => {
    const [a, b] = [await category(), await category()];
    await category("general", a.id);
    expect(
      await constraintOf(
        disposable.pool.query("UPDATE categories SET parent_id = $1 WHERE id = $2", [b.id, a.id]),
      ),
    ).toBe("categories_max_depth");
    const child = await category("general", b.id);
    const c = await category();
    expect(
      await constraintOf(
        disposable.pool.query("UPDATE categories SET parent_id = $1 WHERE id = $2", [
          child.id,
          c.id,
        ]),
      ),
    ).toBe("categories_max_depth");
  });

  it("allows promoting a subcategory back to a root and moving it between roots", async () => {
    const [a, b] = [await category(), await category()];
    const child = await category("general", a.id);
    await disposable.pool.query("UPDATE categories SET parent_id = $1 WHERE id = $2", [
      b.id,
      child.id,
    ]);
    await disposable.pool.query("UPDATE categories SET parent_id = NULL WHERE id = $1", [child.id]);
  });
});

describe("moderation_events", () => {
  const insert = (values: Row) => {
    const cols = Object.keys(values);
    return disposable.pool.query(
      `INSERT INTO moderation_events (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
      Object.values(values),
    );
  };

  it("records an event for a community or a category, never both or neither", async () => {
    const c = await community();
    const cat = await category();
    await insert({
      community_id: c.id,
      action: "confirm_age_rating",
      reason_code: "other",
      from_value: "general",
      to_value: "general",
    });
    await insert({ category_id: cat.id, action: "change_slug" });
    expect(
      await constraintOf(
        insert({ community_id: c.id, category_id: cat.id, action: "confirm_age_rating" }),
      ),
    ).toBe("moderation_events_exactly_one_target");
    expect(await constraintOf(insert({ action: "confirm_age_rating" }))).toBe(
      "moderation_events_exactly_one_target",
    );
  });

  it("validates action, reason code and value lengths", async () => {
    const c = await community();
    expect(await constraintOf(insert({ community_id: c.id, action: "delete" }))).toBe(
      "moderation_events_action_valid",
    );
    expect(
      await constraintOf(
        insert({ community_id: c.id, action: "confirm_age_rating", reason_code: "because" }),
      ),
    ).toBe("moderation_events_reason_valid");
    expect(
      await constraintOf(
        insert({ community_id: c.id, action: "confirm_age_rating", to_value: "v".repeat(121) }),
      ),
    ).toBe("moderation_events_values_length");
  });

  it("is append-only: UPDATE, DELETE and TRUNCATE fail", async () => {
    const c = await community();
    const event = (await insert({ community_id: c.id, action: "confirm_age_rating" }))
      .rows[0] as Row;
    expect(
      await sqlState(
        disposable.pool.query("UPDATE moderation_events SET action = 'reject' WHERE id = $1", [
          event.id,
        ]),
      ),
    ).toBe("23001");
    expect(
      await sqlState(
        disposable.pool.query("DELETE FROM moderation_events WHERE id = $1", [event.id]),
      ),
    ).toBe("23001");
    expect(await sqlState(disposable.pool.query("TRUNCATE moderation_events"))).toBe("23001");
  });

  it("blocks deleting a community or category that has history", async () => {
    const c = await community();
    const cat = await category();
    await insert({ community_id: c.id, action: "confirm_age_rating" });
    await insert({ category_id: cat.id, action: "approve" });
    expect(
      await sqlState(disposable.pool.query("DELETE FROM communities WHERE id = $1", [c.id])),
    ).toBe("23503");
    expect(
      await sqlState(disposable.pool.query("DELETE FROM categories WHERE id = $1", [cat.id])),
    ).toBe("23503");
  });
});

describe("slugs: live and historical never collide", () => {
  const redirects = (slug: string, type = "community") =>
    disposable.pool.query("SELECT * FROM slug_redirects WHERE entity_type = $1 AND old_slug = $2", [
      type,
      slug,
    ]);

  it("renaming records the old slug automatically, for communities and categories", async () => {
    const c = await community();
    await disposable.pool.query("UPDATE communities SET slug = $1 WHERE id = $2", [
      `novo-${unique()}`,
      c.id,
    ]);
    const found = await redirects(c.slug as string);
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]).toMatchObject({
      community_id: c.id,
      category_id: null,
      entity_type: "community",
    });

    const cat = await category();
    await disposable.pool.query("UPDATE categories SET slug = $1 WHERE id = $2", [
      `novo-${unique()}`,
      cat.id,
    ]);
    expect((await redirects(cat.slug as string, "category")).rows[0]).toMatchObject({
      category_id: cat.id,
      entity_type: "category",
    });
  });

  it("an unchanged slug records nothing", async () => {
    const c = await community();
    await disposable.pool.query("UPDATE communities SET slug = slug, title = 'x' WHERE id = $1", [
      c.id,
    ]);
    expect((await redirects(c.slug as string)).rows).toHaveLength(0);
  });

  it("a historical slug cannot be reused by a new or renamed community or category", async () => {
    const old = await community();
    await disposable.pool.query("UPDATE communities SET slug = $1 WHERE id = $2", [
      `atual-${unique()}`,
      old.id,
    ]);
    expect(await constraintOf(community({ slug: old.slug as string }))).toBe(
      "communities_slug_was_used",
    );
    const other = await community();
    expect(
      await constraintOf(
        disposable.pool.query("UPDATE communities SET slug = $1 WHERE id = $2", [
          old.slug,
          other.id,
        ]),
      ),
    ).toBe("communities_slug_was_used");
    // the owner itself cannot go back either
    expect(
      await constraintOf(
        disposable.pool.query("UPDATE communities SET slug = $1 WHERE id = $2", [old.slug, old.id]),
      ),
    ).toBe("communities_slug_was_used");

    const cat = await category();
    await disposable.pool.query("UPDATE categories SET slug = $1 WHERE id = $2", [
      `atual-${unique()}`,
      cat.id,
    ]);
    const sql = "INSERT INTO categories (slug, name, age_scope) VALUES ($1, 'n', 'general')";
    expect(await constraintOf(disposable.pool.query(sql, [cat.slug]))).toBe(
      "categories_slug_was_used",
    );
  });

  it("community and category slugs are separate namespaces", async () => {
    const cat = await category();
    await disposable.pool.query("UPDATE categories SET slug = $1 WHERE id = $2", [
      `atual-${unique()}`,
      cat.id,
    ]);
    await community({ slug: cat.slug as string });
  });

  it("a redirect cannot name a live slug, directly inserted", async () => {
    const c = await community();
    const other = await community();
    const sql =
      "INSERT INTO slug_redirects (entity_type, community_id, old_slug) VALUES ('community', $1, $2)";
    expect(await constraintOf(disposable.pool.query(sql, [other.id, c.slug]))).toBe(
      "slug_redirects_slug_is_live",
    );
  });

  it("a duplicate historical slug and a malformed or reserved one are rejected", async () => {
    const c = await community();
    const sql =
      "INSERT INTO slug_redirects (entity_type, community_id, old_slug) VALUES ('community', $1, $2)";
    await disposable.pool.query(sql, [c.id, `antigo-${unique()}`]);
    const repeated = `repetido-${unique()}`;
    await disposable.pool.query(sql, [c.id, repeated]);
    expect(await constraintOf(disposable.pool.query(sql, [c.id, repeated]))).toBe(
      "slug_redirects_entity_type_old_slug_key",
    );
    expect(await constraintOf(disposable.pool.query(sql, [c.id, "Mal Formado"]))).toBe(
      "slug_redirects_slug_format",
    );
    expect(await constraintOf(disposable.pool.query(sql, [c.id, "admin"]))).toBe(
      "slug_redirects_slug_not_reserved",
    );
  });

  it("a redirect must match its entity type", async () => {
    const c = await community();
    const cat = await category();
    expect(
      await constraintOf(
        disposable.pool.query(
          "INSERT INTO slug_redirects (entity_type, community_id, old_slug) VALUES ('category', $1, 'tipo-errado')",
          [c.id],
        ),
      ),
    ).toBe("slug_redirects_target_matches_type");
    expect(
      await constraintOf(
        disposable.pool.query(
          "INSERT INTO slug_redirects (entity_type, community_id, category_id, old_slug) VALUES ('community', $1, $2, 'dois-alvos')",
          [c.id, cat.id],
        ),
      ),
    ).toBe("slug_redirects_target_matches_type");
  });

  it("is append-only and keeps its owner from being deleted", async () => {
    const c = await community();
    await disposable.pool.query("UPDATE communities SET slug = $1 WHERE id = $2", [
      `seguinte-${unique()}`,
      c.id,
    ]);
    expect(
      await sqlState(
        disposable.pool.query("DELETE FROM slug_redirects WHERE old_slug = $1", [c.slug]),
      ),
    ).toBe("23001");
    expect(
      await sqlState(
        disposable.pool.query("UPDATE slug_redirects SET old_slug = 'outro' WHERE old_slug = $1", [
          c.slug,
        ]),
      ),
    ).toBe("23001");
    expect(await sqlState(disposable.pool.query("TRUNCATE slug_redirects"))).toBe("23001");
    expect(
      await sqlState(disposable.pool.query("DELETE FROM communities WHERE id = $1", [c.id])),
    ).toBe("23503");
  });
});

describe("structure of the integrity layer", () => {
  it("has every expected trigger, enabled", async () => {
    const result = await disposable.pool.query<{ tgname: string; tgenabled: string }>(
      "SELECT tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname",
    );
    const enabled = Object.fromEntries(result.rows.map((row) => [row.tgname, row.tgenabled]));
    for (const name of [
      "categories_enforce_depth",
      "categories_guard_slug",
      "categories_record_old_slug",
      "categories_set_updated_at",
      "communities_guard_slug",
      "communities_published_one_primary",
      "communities_record_old_slug",
      "communities_set_updated_at",
      "community_categories_published_one_primary",
      "moderation_events_append_only",
      "moderation_events_no_truncate",
      "slug_redirects_append_only",
      "slug_redirects_guard",
      "slug_redirects_no_truncate",
    ]) {
      expect(enabled[name], name).toBe("O");
    }
  });

  it("the primary-category triggers are deferred constraint triggers", async () => {
    const result = await disposable.pool.query(
      `SELECT tgname, tgdeferrable, tginitdeferred FROM pg_trigger
       WHERE tgname IN ('communities_published_one_primary', 'community_categories_published_one_primary') ORDER BY tgname`,
    );
    expect(result.rows).toEqual([
      { tgname: "communities_published_one_primary", tgdeferrable: true, tginitdeferred: true },
      {
        tgname: "community_categories_published_one_primary",
        tgdeferrable: true,
        tginitdeferred: true,
      },
    ]);
  });

  it("every function has a fixed search_path", async () => {
    const result = await disposable.pool.query<{ proname: string; proconfig: string[] | null }>(
      `SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prokind = 'f'
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
    );
    expect(result.rows.length).toBeGreaterThanOrEqual(10);
    for (const row of result.rows) {
      expect(
        row.proconfig?.some((entry) => entry.startsWith("search_path=")),
        row.proname,
      ).toBe(true);
    }
  });
});

// Keeps the type import used even when no test needs a raw client above.
export type { PoolClient };
