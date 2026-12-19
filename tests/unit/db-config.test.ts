import { describe, expect, it } from "vitest";
import {
  DatabaseConfigError,
  databaseName,
  describeDatabase,
  getDatabaseUrl,
  isLocalOnlyListenAddresses,
  withDatabaseName,
} from "../../src/db/config.ts";

const local = "postgres://user:s3cret@localhost:5432/megagrupos_dev";

describe("getDatabaseUrl", () => {
  it("requires DATABASE_URL", () => {
    expect(() => getDatabaseUrl({})).toThrow(DatabaseConfigError);
  });

  it.each([
    "postgres://u:p@localhost:5432/db",
    "postgresql://u:p@127.0.0.1:5432/db",
    "postgres://u:p@[::1]:5432/db",
  ])("accepts the local host in %s", (value) => {
    expect(getDatabaseUrl({ DATABASE_URL: value }).href).toBe(new URL(value).href);
  });

  it.each([
    "postgres://u:p@db.example.com:5432/db",
    "postgres://u:p@10.0.0.5:5432/db",
    "postgres://u:p@ep-123.sa-east-1.aws.neon.tech/db",
  ])("refuses the remote host in %s by default", (value) => {
    expect(() => getDatabaseUrl({ DATABASE_URL: value })).toThrow(/non-local/);
  });

  it("allows a remote host only with the exact opt-in value", () => {
    const value = "postgres://u:p@db.example.com:5432/db";
    expect(() => getDatabaseUrl({ DATABASE_URL: value, DATABASE_ALLOW_REMOTE: "1" })).toThrow();
    expect(getDatabaseUrl({ DATABASE_URL: value, DATABASE_ALLOW_REMOTE: "true" }).hostname).toBe(
      "db.example.com",
    );
  });

  it("rejects other schemes and invalid values without echoing them", () => {
    expect(() => getDatabaseUrl({ DATABASE_URL: "mysql://u:p@localhost/db" })).toThrow(/postgres/);
    try {
      getDatabaseUrl({ DATABASE_URL: "not a url with s3cret" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("s3cret");
    }
  });
});

describe("database URL helpers", () => {
  it("never exposes the password when describing a database", () => {
    const description = describeDatabase(new URL(local));
    expect(description).toBe("localhost:5432/megagrupos_dev as user");
    expect(description).not.toContain("s3cret");
  });

  it("swaps only the database name", () => {
    const next = withDatabaseName(new URL(local), "megagrupos_test_0123456789abcdef");
    expect(databaseName(next)).toBe("megagrupos_test_0123456789abcdef");
    expect(next.username).toBe("user");
    expect(next.hostname).toBe("localhost");
  });
});

describe("isLocalOnlyListenAddresses", () => {
  it.each(["localhost", "127.0.0.1", "::1", "localhost,127.0.0.1", " Localhost , ::1 "])(
    "accepts %j",
    (value) => {
      expect(isLocalOnlyListenAddresses(value)).toBe(true);
    },
  );

  it.each([
    "*",
    "0.0.0.0",
    "::",
    "",
    " ",
    ",",
    "localhost,10.0.0.5",
    "192.168.0.10",
    "db.example.com",
  ])("rejects %j", (value) => {
    expect(isLocalOnlyListenAddresses(value)).toBe(false);
  });
});
