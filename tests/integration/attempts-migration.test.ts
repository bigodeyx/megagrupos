import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolder } from "../../src/db/migrate.ts";
import { createInvitedUser } from "../../src/auth/operator.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";

// EXPERIMENT: 0012 -> 0013 over existing data, and drizzle/reversions/0013_revert.sql back again.
let disposable: DisposableDatabase;
let previous: string;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  previous = await mkdtemp(join(tmpdir(), "mg-mig-"));
  await mkdir(join(previous, "meta"));
  const journal = JSON.parse(
    await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8"),
  ) as { entries: { tag: string }[] };
  const last = journal.entries.findIndex((e) => e.tag === "0012_s4_two_person_decisions");
  const kept = journal.entries.slice(0, last + 1);
  for (const entry of kept) {
    await copyFile(join(migrationsFolder, `${entry.tag}.sql`), join(previous, `${entry.tag}.sql`));
  }
  await writeFile(
    join(previous, "meta", "_journal.json"),
    JSON.stringify({ ...journal, entries: kept }),
  );
});
afterAll(async () => {
  await rm(previous, { recursive: true, force: true });
  await disposable.drop();
});

const rows = async (sql: string, values?: unknown[]) =>
  (await disposable.pool.query(sql, values)).rows;

/** Definition, owner and grants of every function; grants of every table. */
const schema = async () => ({
  functions: await rows(
    `SELECT p.oid::regprocedure::text AS name, pg_get_functiondef(p.oid) AS body,
            r.rolname AS owner, coalesce(p.proacl::text, '') AS acl
       FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
      WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`,
  ),
  tables: await rows(
    `SELECT relname, coalesce(relacl::text, '') AS acl FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`,
  ),
  schema: await rows("SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public'"),
});

describe("migration 0013 and its reversal", () => {
  it("upgrades a database with data, and reverts to the 0012 functions and grants", async () => {
    await migrate(disposable.db, { migrationsFolder: previous });
    const { userId } = await createInvitedUser(disposable.pool, {
      email: "mig@example.test",
      displayName: "Teste",
    });
    await rows("UPDATE users SET state = 'active', activated_at = now() WHERE id = $1", [userId]);
    for (let i = 0; i < 4; i += 1) {
      await rows("SELECT auth_verifier_log_rejection('totp_rejected', $1, 'code')", [userId]);
    }
    const locked = async () => (await rows("SELECT auth_is_locked($1) AS l", [userId]))[0].l;
    const data = () => rows("SELECT id, kind, user_id, at FROM auth_events ORDER BY id");
    const before = await schema();
    const events = await data();

    await migrate(disposable.db, { migrationsFolder });
    expect(await data()).toEqual(events);
    expect(await locked()).toBe(false);
    // The four old failures count: the fifth guess is reserved, the sixth is not.
    const reserve = async () =>
      (
        await rows("SELECT * FROM auth_verifier_begin_secret_login($1, 'recovery_login', 3000)", [
          "mig@example.test",
        ])
      )[0].out_status;
    expect([await reserve(), await reserve()]).toEqual(["ok", "locked"]);

    const script = await readFile(
      fileURLToPath(new URL("../../drizzle/reversions/0013_revert.sql", import.meta.url)),
      "utf8",
    );
    const client = await disposable.pool.connect();
    try {
      // An attempt still counts: reverting now would forget it.
      await expect(client.query(script)).rejects.toThrow(/wait before reverting/);
      await client.query("ROLLBACK");
      // Fifteen minutes later (the guard trigger forbids rewriting history, so it is disabled).
      await rows("ALTER TABLE auth_attempts DISABLE TRIGGER auth_attempts_decided_once");
      await rows("UPDATE auth_attempts SET created_at = now() - interval '16 minutes'");
      await rows("ALTER TABLE auth_attempts ENABLE TRIGGER auth_attempts_decided_once");
      await client.query(script);
    } finally {
      client.release();
    }

    const after = await schema();
    // Left behind on purpose: the two tables and their guard function.
    expect(after.functions.filter((f) => f.name !== "forbid_auth_attempts_change()")).toEqual(
      before.functions,
    );
    expect(
      after.tables.filter((t) => !["auth_attempts", "auth_throttle"].includes(t.relname)),
    ).toEqual(before.tables);
    expect(after.schema).toEqual(before.schema);
    for (const left of after.tables.filter((t) =>
      ["auth_attempts", "auth_throttle"].includes(t.relname),
    )) {
      expect(left.acl).not.toContain("megagrupos_definer");
    }
    expect(await data()).toEqual(events);
    await rows("SELECT auth_verifier_accept_totp($1, 1, $2)", [userId, randomBytes(32)]);
  });
});
