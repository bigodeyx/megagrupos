import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Drizzle applies a migration only when its "when" is newer than the last one applied, so a number
// reused or a timestamp out of order is skipped without any error.
describe("migration numbering", () => {
  const { entries } = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as {
    entries: { idx: number; tag: string; when: number }[];
  };

  it("is consecutive, unique and strictly newer each time", () => {
    entries.forEach((entry, position) => {
      expect(entry.idx, entry.tag).toBe(position);
      expect(entry.tag.startsWith(String(position).padStart(4, "0")), entry.tag).toBe(true);
      if (position > 0) expect(entry.when, entry.tag).toBeGreaterThan(entries[position - 1]!.when);
    });
  });

  it("has exactly one journal entry per SQL file", () => {
    const files = readdirSync("drizzle").filter((file) => file.endsWith(".sql"));
    expect(files.sort()).toEqual(entries.map((entry) => `${entry.tag}.sql`).sort());
  });
});
