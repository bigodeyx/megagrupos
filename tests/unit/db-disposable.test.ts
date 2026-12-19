import { describe, expect, it } from "vitest";
import {
  assertDisposableDatabaseName,
  assertDroppableDatabase,
  isProtectedDatabaseName,
  createDisposableDatabaseName,
  isDisposableDatabaseName,
} from "../../src/db/disposable.ts";

describe("disposable database names", () => {
  it("generates unique, identifiable names", () => {
    const names = new Set(Array.from({ length: 50 }, () => createDisposableDatabaseName()));
    expect(names.size).toBe(50);
    for (const name of names) expect(isDisposableDatabaseName(name)).toBe(true);
  });

  it.each([
    "megagrupos_dev",
    "megagrupos",
    "postgres",
    "template0",
    "template1",
    "megagrupos_test_",
    "megagrupos_test_dev",
    "megagrupos_test_0123456789ABCDEF",
    "megagrupos_test_0123456789abcde",
    "megagrupos_test_0123456789abcdef0",
    'megagrupos_test_0123456789abcdef"; DROP DATABASE megagrupos_dev; --',
    " megagrupos_test_0123456789abcdef",
    "",
  ])("refuses to treat %j as disposable", (name) => {
    expect(isDisposableDatabaseName(name)).toBe(false);
    expect(() => assertDisposableDatabaseName(name)).toThrow(/disposable/);
  });

  it("accepts the exact pattern", () => {
    expect(() => assertDisposableDatabaseName("megagrupos_test_0123456789abcdef")).not.toThrow();
  });

  it("treats the real and system databases as protected", () => {
    for (const name of ["megagrupos_dev", "postgres", "template0", "template1", " POSTGRES "]) {
      expect(isProtectedDatabaseName(name)).toBe(true);
    }
    expect(isProtectedDatabaseName("megagrupos_test_0123456789abcdef")).toBe(false);
  });
});

describe("assertDroppableDatabase", () => {
  const disposable = "megagrupos_test_0123456789abcdef";

  it("allows a disposable database that is not the connected one", () => {
    expect(() => assertDroppableDatabase(disposable, "megagrupos_dev")).not.toThrow();
  });

  it.each(["megagrupos_dev", "postgres", "template1"])("refuses %s", (name) => {
    expect(() => assertDroppableDatabase(name, "postgres")).toThrow();
  });

  it("refuses the database the connection points to", () => {
    expect(() => assertDroppableDatabase(disposable, disposable)).toThrow(/connection URL/);
  });
});
