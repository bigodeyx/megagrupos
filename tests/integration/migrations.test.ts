import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isDisposableDatabaseName } from "../../src/db/disposable.ts";
import { migrationsFolder, runMigrations } from "../../src/db/migrate.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

// Every test gets its own empty database, so the tests do not depend on execution order.
let disposable: DisposableDatabase;

beforeEach(async () => {
  disposable = await createDisposableDatabase();
});
afterEach(async () => {
  await disposable.drop();
});

interface Journal {
  entries: { idx: number; tag: string }[];
}

function readJournal(): Journal {
  return JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as Journal;
}

async function journalRows(): Promise<number> {
  const result = await disposable.pool.query<{ count: string }>(
    "SELECT count(*) AS count FROM drizzle.__drizzle_migrations",
  );
  return Number(result.rows[0]?.count);
}

async function extensionNames(): Promise<string[]> {
  const result = await disposable.pool.query<{ extname: string }>(
    "SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm', 'unaccent') ORDER BY extname",
  );
  return result.rows.map((row) => row.extname);
}

describe("migrations on a disposable database", () => {
  it("runs on a uniquely named disposable database, not on a real one", async () => {
    expect(isDisposableDatabaseName(disposable.name)).toBe(true);
    const result = await disposable.pool.query<{ name: string }>(
      "SELECT current_database() AS name",
    );
    expect(result.rows[0]?.name).toBe(disposable.name);
  });

  it("starts empty: no extensions of ours, no journal", async () => {
    expect(await extensionNames()).toEqual([]);
    const journal = await disposable.pool.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = 'drizzle'",
    );
    expect(journal.rowCount).toBe(0);
  });

  it("applies migration 0000 from an empty database and records it once", async () => {
    await runMigrations(disposable.db);

    const journal = readJournal();
    expect(journal.entries[0]?.tag).toBe("0000_extensions");
    expect(await extensionNames()).toEqual(["pg_trgm", "unaccent"]);
    expect(await journalRows()).toBe(journal.entries.length);
  });

  it("does not duplicate the journal or fail when applied a second time", async () => {
    await runMigrations(disposable.db);
    const afterFirst = await journalRows();

    await runMigrations(disposable.db);

    expect(await journalRows()).toBe(afterFirst);
    expect(await journalRows()).toBe(readJournal().entries.length);
    expect(await extensionNames()).toEqual(["pg_trgm", "unaccent"]);
  });

  it("makes the extensions usable for Portuguese search", async () => {
    await runMigrations(disposable.db);
    const result = await disposable.pool.query<{ plain: string; sim: number }>(
      "SELECT unaccent('educação ação') AS plain, similarity('educacao', 'educação') AS sim",
    );
    expect(result.rows[0]?.plain).toBe("educacao acao");
    expect(Number(result.rows[0]?.sim)).toBeGreaterThan(0);
  });

  it("creates exactly the catalog tables, with no leftovers", async () => {
    await runMigrations(disposable.db);
    const result = await disposable.pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
    );
    expect(result.rows.map((row) => row.table_name)).toEqual([
      "age_confirmation_pending",
      "auth_config",
      "auth_events",
      "categories",
      "communities",
      "community_categories",
      "community_change_pending",
      "invitations",
      "legal_preservation_orders",
      "legal_review_records",
      "login_verifications",
      "moderation_approval_requests",
      "moderation_authorizations",
      "moderation_chain_head",
      "moderation_events",
      "operator_identities",
      "rbac_permissions",
      "rbac_role_permissions",
      "rbac_role_scopes",
      "rbac_roles",
      "recovery_approvals",
      "recovery_codes",
      "recovery_requests",
      "report_change_pending",
      "reports",
      "role_assignments",
      "role_grant_approvals",
      "role_grant_requests",
      "sessions",
      "slug_redirects",
      "submission_categories",
      "submission_change_pending",
      "submission_gate",
      "submission_rate",
      "submissions",
      "totp_factors",
      "users",
      "verification_logs",
      "webauthn_challenges",
      "webauthn_credentials",
    ]);
    const views = await disposable.pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.views WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(views.rows.map((row) => row.table_name)).toEqual([
      "public_categories",
      "public_communities",
      "public_community_categories",
      "public_slug_redirects",
    ]);
  });

  it("is purely additive: no migration statement drops, truncates or deletes anything", () => {
    for (const entry of readJournal().entries) {
      const sql = readFileSync(`${migrationsFolder}/${entry.tag}.sql`, "utf8").replace(
        /^\s*--.*$/gm,
        "",
      );
      for (const statement of sql.split("--> statement-breakpoint")) {
        const text = statement.trim();
        expect(text, entry.tag).not.toMatch(/^(DROP|TRUNCATE|DELETE|UPDATE)\b/i);
        expect(text, entry.tag).not.toMatch(/^ALTER\s+TABLE[\s\S]*\bDROP\b/i);
      }
    }
  });
});
