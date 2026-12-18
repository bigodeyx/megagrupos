import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe(".env.example", () => {
  const content = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");

  it("ships with indexing disabled", () => {
    expect(content).toMatch(/^SITE_INDEXING_ENABLED=false$/m);
  });

  it("points to a local, non-public site URL", () => {
    expect(content).toMatch(/^NEXT_PUBLIC_SITE_URL=http:\/\/localhost:3000$/m);
  });
});
