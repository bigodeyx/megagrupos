import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.ts";
import {
  checkRules,
  collectSnapshot,
  diffSnapshots,
  type SchemaSnapshot,
} from "../../src/db/integrity.ts";
import { withDatabaseName } from "../../src/db/config.ts";
import { baseDatabaseUrl, createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

// db/schema-manifest.json is the reviewed record of ownership, privileges, triggers, functions
// and constraints. A migration that changes any of them must change the manifest in the same PR
// (pnpm db:manifest); a manifest edited by hand without a migration fails here.
const MANIFEST = new URL("../../db/schema-manifest.json", import.meta.url);

let disposable: DisposableDatabase;
beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
});
afterAll(async () => {
  await disposable.drop();
});

describe("schema manifest", () => {
  it("matches a freshly migrated database (regenerate with pnpm db:manifest)", async () => {
    const live = await collectSnapshot(disposable.pool);
    if (process.env.UPDATE_SCHEMA_MANIFEST === "true") {
      writeFileSync(MANIFEST, `${JSON.stringify(live, null, 2)}\n`);
    }
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as SchemaSnapshot;
    expect(diffSnapshots(manifest, live)).toEqual([]);
  });

  it("the ownership and membership rules hold after the migrations", async () => {
    expect(await checkRules(disposable.pool)).toEqual([]);
  });

  it("records what the plan requires: nothing open to PUBLIC, triggers enabled, definer functions pinned", async () => {
    const live = await collectSnapshot(disposable.pool);
    for (const [name, relation] of Object.entries(live.relations)) {
      expect(
        relation.acl.filter((e) => e.startsWith("PUBLIC:")),
        name,
      ).toEqual([]);
      expect(relation.owner, name).toBe("OWNER");
    }
    for (const [name, fn] of Object.entries(live.functions)) {
      expect(
        fn.acl.filter((e) => e.startsWith("PUBLIC:")),
        name,
      ).toEqual([]);
      if (fn.securityDefiner) {
        expect(fn.owner, name).toBe("megagrupos_definer");
        expect(
          fn.config.some((c) => c.startsWith("search_path=") && c.endsWith("pg_temp")),
          name,
        ).toBe(true);
        // Closed by default; the only EXECUTE grants are the web application's two session functions and
        // the verifier's own functions. Moderation entry points and internal helpers have none.
        const expected = /^auth_(validate_session|revoke_session|check_permission)\(/.test(name)
          ? ["megagrupos_app_admin:EXECUTE"]
          : name.startsWith("auth_verifier_")
            ? ["megagrupos_auth_verifier:EXECUTE"]
            : [];
        expect(fn.acl, name).toEqual(expected);
      } else {
        expect(fn.owner, name).toBe("OWNER");
      }
    }
    for (const line of live.triggers) expect(line, line).toMatch(/\| O \|/);
    expect(live.databasePublicPrivileges).toEqual(["CONNECT"]);
    expect(live.schemaAcl).toEqual(
      [
        "megagrupos_app_admin:USAGE",
        "megagrupos_app_public:USAGE",
        "megagrupos_auth_verifier:USAGE",
        "megagrupos_definer:USAGE",
      ].sort(),
    );
  });

  it("detects tampering: a disabled trigger, a regrant, a changed function body (rolled back afterwards)", async () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as SchemaSnapshot;
    const client = await disposable.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE reports DISABLE TRIGGER reports_assign_legal_hold");
      await client.query("GRANT UPDATE ON communities TO megagrupos_app_public");
      await client.query(
        "CREATE OR REPLACE FUNCTION reports_assign_legal_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
      );
      const problems = diffSnapshots(manifest, await collectSnapshot(client)).join("\n");
      expect(problems).toContain("reports.reports_assign_legal_hold");
      expect(problems).toContain("megagrupos_app_public:UPDATE");
      expect(problems).toContain("reports_assign_legal_hold()");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(diffSnapshots(manifest, await collectSnapshot(disposable.pool))).toEqual([]);
  });

  it("db:verify-integrity passes on a migrated database and fails on a tampered one", async () => {
    const run = () =>
      spawnSync(
        process.execPath,
        ["--no-warnings", "--experimental-strip-types", "scripts/db-verify-integrity.ts"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            DATABASE_URL: withDatabaseName(baseDatabaseUrl(), disposable.name).href,
          },
        },
      );
    const ok = run();
    expect(ok.stdout + ok.stderr).toContain("Integrity check passed");
    expect(ok.status).toBe(0);
    await disposable.pool.query(
      "ALTER TABLE community_change_pending DISABLE TRIGGER community_change_pending_guard",
    );
    const bad = run();
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("community_change_pending_guard");
    expect(bad.stderr).not.toMatch(/postgres:\/\//);
    await disposable.pool.query(
      "ALTER TABLE community_change_pending ENABLE TRIGGER community_change_pending_guard",
    );
    expect(run().status).toBe(0);
  });
});
