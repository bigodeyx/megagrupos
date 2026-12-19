import { randomBytes } from "node:crypto";

/** Only databases with this prefix and a 16-hex-digit id may ever be created or dropped by tests. */
const DISPOSABLE_PATTERN = /^megagrupos_test_[a-f0-9]{16}$/;

/** Never created or dropped by any automated routine, whatever else is true. */
const PROTECTED_DATABASES = new Set(["megagrupos_dev", "postgres", "template0", "template1"]);

export function createDisposableDatabaseName(id: string = randomBytes(8).toString("hex")): string {
  const name = `megagrupos_test_${id}`;
  assertDisposableDatabaseName(name);
  return name;
}

export function isProtectedDatabaseName(name: string): boolean {
  return PROTECTED_DATABASES.has(name.trim().toLowerCase());
}

export function isDisposableDatabaseName(name: string): boolean {
  return !isProtectedDatabaseName(name) && DISPOSABLE_PATTERN.test(name);
}

export function assertDisposableDatabaseName(name: string): void {
  if (!isDisposableDatabaseName(name)) {
    throw new Error(
      `Refusing to touch database "${name}": it is not an identified disposable test database.`,
    );
  }
}

/**
 * Last gate before any DROP DATABASE: the name must be disposable and must not be the database
 * the connection URL points to.
 */
export function assertDroppableDatabase(name: string, connectedDatabase: string): void {
  assertDisposableDatabaseName(name);
  if (name === connectedDatabase) {
    throw new Error("Refusing to drop the database the connection URL points to.");
  }
}
