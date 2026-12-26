import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eraseContact } from "../../scripts/db-retention.ts";
import { runMigrations } from "../../src/db/migrate.ts";
import { createDisposableDatabase, type DisposableDatabase } from "./helpers.ts";
import { canCreateRoles, createLoginRole, type LoginRole } from "./roles-kit.ts";

// Retention and erasure of public submissions. Synthetic data only.
let disposable: DisposableDatabase;
let visitor: LoginRole | undefined;

beforeAll(async () => {
  disposable = await createDisposableDatabase();
  await runMigrations(disposable.db);
  if (await canCreateRoles(disposable.pool)) {
    visitor = await createLoginRole(disposable.pool, disposable.name, "megagrupos_app_public");
  }
});
afterAll(async () => {
  await visitor?.drop();
  await disposable.drop();
});

/** A pending row, or a decided one, of a given age. Triggers are skipped only to backdate. */
async function seed(name: string, age: number, decided: boolean, contact = "pessoa@exemplo.test") {
  const client = await disposable.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO submissions (type, title, raw_telegram_url, telegram_username,
         normalized_telegram_url, language, proposed_age_rating, contact, status, reviewed_at,
         rejection_reason, created_at)
       VALUES ('group', 'Grupo', $1, $2, $1, 'pt-BR', 'general', $3, $4,
         CASE WHEN $5 THEN now() - make_interval(days => $6) END,
         CASE WHEN $5 THEN 'other' END, now() - make_interval(days => $6))`,
      [`https://t.me/${name}`, name, contact, decided ? "rejected" : "received", decided, age],
    );
    await client.query("COMMIT");
  } finally {
    client.release();
  }
}
const found = async (name: string) =>
  (
    await disposable.pool.query<{ contact: string | null }>(
      "SELECT contact FROM submissions WHERE telegram_username = $1",
      [name],
    )
  ).rows;

describe("retention of public submissions", () => {
  it("deletes old pending rows and blanks old decided contacts, nothing else", async (context) => {
    if (!visitor) return context.skip();
    await seed("antiga_pendente", 91, false);
    await seed("nova_pendente", 89, false);
    await seed("antiga_decidida", 31, true);
    await seed("nova_decidida", 29, true);
    await disposable.pool.query(
      `INSERT INTO submission_rate VALUES ($1, now() - interval '25 hours'), ($1, now())`,
      [randomBytes(32)],
    );
    await visitor.pool.query("SELECT public_submission_retention()");
    expect(await found("antiga_pendente")).toEqual([]);
    expect(await found("nova_pendente")).toEqual([{ contact: "pessoa@exemplo.test" }]);
    expect(await found("antiga_decidida")).toEqual([{ contact: null }]);
    expect(await found("nova_decidida")).toEqual([{ contact: "pessoa@exemplo.test" }]);
    expect((await disposable.pool.query("SELECT 1 FROM submission_rate")).rowCount).toBe(1);
  });

  it("erases one address on request, whatever its age", async () => {
    await seed("pedido_pendente", 1, false, "Quem@Exemplo.test");
    await seed("pedido_decidido", 1, true, "quem@exemplo.test");
    await seed("outra_pessoa", 1, false, "outra@exemplo.test");
    expect(await eraseContact(disposable.pool, " quem@exemplo.test ")).toEqual({
      deleted: 1,
      blanked: 1,
    });
    expect(await found("pedido_pendente")).toEqual([]);
    expect(await found("pedido_decidido")).toEqual([{ contact: null }]);
    expect(await found("outra_pessoa")).toEqual([{ contact: "outra@exemplo.test" }]);
    await expect(eraseContact(disposable.pool, "%")).rejects.toThrow();
  });
});
