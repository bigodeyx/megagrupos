import { describe, expect, it } from "vitest";
import {
  assertDisposableDatabaseName,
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
});
