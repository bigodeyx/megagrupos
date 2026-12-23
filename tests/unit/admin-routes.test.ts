import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NON_PRODUCTION_PATHS, OPEN_PATHS } from "../../admin/lib/route-gate";
import { listSourceFiles } from "../support/import-graph.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const APP = join(ROOT, "admin", "app");

/** URL path of a file of the app router (route groups removed). */
function routeOf(file: string): string | null {
  const r = relative(APP, file).replaceAll("\\", "/");
  const match = r.match(/^(.*?)(?:^|\/)?(page\.tsx|route\.ts|robots\.ts|sitemap\.ts)$/);
  if (!match) return null;
  const folder = (match[1] ?? "").replace(/\([^)]*\)\/?/g, "").replace(/\/$/, "");
  if (match[2] === "robots.ts") return "/robots.txt";
  if (match[2] === "sitemap.ts") return "/sitemap.xml";
  return "/" + folder;
}

/** Routes that are public by design (no data, no session). Anything else must call the data layer. */
const PUBLIC_BY_DESIGN: Record<string, string> = {
  "/saude": "liveness: empty body",
  "/robots.txt": "Disallow: /",
  "/sonda": "static security probe, outside production only",
};

describe("every route of the administrative app is either public by design or goes through the DAL", () => {
  const files = listSourceFiles(ROOT, APP).filter((f) => routeOf(f) !== null);
  const routes = files.map((f) => ({
    file: relative(ROOT, f).replaceAll("\\", "/"),
    path: routeOf(f) as string,
  }));

  it("finds the real routes (not vacuous)", () => {
    expect(routes.map((r) => r.path).sort()).toEqual(["/robots.txt", "/saude", "/sonda"]);
  });

  it("the proxy's allow-lists match the public-by-design table exactly", () => {
    expect([...OPEN_PATHS, ...NON_PRODUCTION_PATHS].sort()).toEqual(
      Object.keys(PUBLIC_BY_DESIGN).sort(),
    );
  });

  it("each route outside the table imports and calls the data access layer", () => {
    for (const route of routes) {
      if (route.path in PUBLIC_BY_DESIGN) continue;
      const code = readFileSync(join(ROOT, route.file), "utf8");
      expect(code, route.file).toMatch(/from\s+["'][./]*(?:.*\/)?lib\/data\/session["']/);
      expect(code, route.file).toMatch(/\brequire(?:Full)?Session\(|\brequirePermission\(/);
    }
  });

  it("public-by-design routes carry no data access and no session", () => {
    for (const route of routes) {
      if (!(route.path in PUBLIC_BY_DESIGN)) continue;
      const code = readFileSync(join(ROOT, route.file), "utf8");
      expect(code, route.file).not.toMatch(/lib\/data|cookies\(|process\.env|pg["']/);
    }
  });

  it("no Server Action or API handler exists yet (S5.0 exposes no function)", () => {
    for (const file of listSourceFiles(ROOT, join(ROOT, "admin"))) {
      expect(readFileSync(file, "utf8"), relative(ROOT, file)).not.toMatch(
        /^\s*["']use server["']/m,
      );
    }
    expect(routes.filter((r) => r.file.endsWith("route.ts")).map((r) => r.path)).toEqual([
      "/saude",
    ]);
  });
});
