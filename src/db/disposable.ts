import { randomBytes } from "node:crypto";

/** Only databases with this prefix and a 16-hex-digit id may ever be created or dropped by tests. */
const DISPOSABLE_PATTERN = /^megagrupos_test_[a-f0-9]{16}$/;

export function createDisposableDatabaseName(id: string = randomBytes(8).toString("hex")): string {
  const name = `megagrupos_test_${id}`;
  assertDisposableDatabaseName(name);
  return name;
}

export function isDisposableDatabaseName(name: string): boolean {
  return DISPOSABLE_PATTERN.test(name);
}

export function assertDisposableDatabaseName(name: string): void {
  if (!isDisposableDatabaseName(name)) {
    throw new Error(
      `Refusing to touch database "${name}": it is not an identified disposable test database.`,
    );
  }
}
