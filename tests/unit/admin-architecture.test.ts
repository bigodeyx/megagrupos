import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractSpecifiers,
  findViolations,
  hasDirective,
  isInside,
  listSourceFiles,
} from "../support/import-graph.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const rel = (root: string, file: string) => relative(root, file).replaceAll("\\", "/");

/**
 * Isolation of the administrative application (docs/STAGE-5-S5-PROPOSAL.md, 3.2, 3.3):
 *  - nothing public can reach admin/ (direct or transitive);
 *  - nothing in admin/ can reach src/ (S5.0 allows NO importer of src/: the list below is empty and
 *    grows only through a reviewed change of this test, the way AUTHORIZE_IMPORTERS_ALLOWED does);
 *  - only admin/lib/data may talk to the database driver.
 */
const ADMIN_FILES_ALLOWED_TO_REACH_SRC: string[] = [];
const DATABASE_DRIVER = /["'](pg|drizzle-orm)(\/[^"']*)?["']/;

function adminEntries(root: string): string[] {
  const entries = new Set<string>();
  const admin = join(root, "admin");
  for (const file of listSourceFiles(root)) {
    if (!isInside(file, admin)) continue;
    const name = basename(file);
    if (isInside(file, join(admin, "app"))) entries.add(file);
    if (/^(middleware|proxy|instrumentation)\.[cm]?[jt]sx?$/.test(name)) entries.add(file);
    if (/^next\.config\.[cm]?[jt]s$/.test(name)) entries.add(file);
    if (hasDirective(readFileSync(file, "utf8"), "use server")) entries.add(file);
  }
  return [...entries];
}

function publicEntries(root: string): string[] {
  const admin = join(root, "admin");
  const entries = new Set<string>();
  for (const file of listSourceFiles(root)) {
    const r = rel(root, file);
    if (isInside(file, admin)) continue;
    if (r.startsWith("src/") || /^(next\.config|middleware|proxy|instrumentation)\./.test(r)) {
      entries.add(file);
    }
  }
  return [...entries];
}

const intoAdmin = (root: string) => (file: string) => isInside(file, join(root, "admin"));
const intoSrc = (root: string) => (file: string) => isInside(file, join(root, "src"));
const chains = (root: string, violations: ReturnType<typeof findViolations>) =>
  violations.map((v) => v.chain.map((f) => rel(root, f)).join(" > "));

describe("admin isolation (real repository)", () => {
  it("finds the real entry points (guards against a vacuous check)", () => {
    const entries = adminEntries(ROOT).map((f) => rel(ROOT, f));
    expect(entries).toEqual(
      expect.arrayContaining([
        "admin/app/layout.tsx",
        "admin/app/saude/route.ts",
        "admin/proxy.ts",
        "admin/instrumentation.ts",
        "admin/next.config.ts",
      ]),
    );
    const publicFiles = publicEntries(ROOT).map((f) => rel(ROOT, f));
    expect(publicFiles).toEqual(
      expect.arrayContaining(["src/app/page.tsx", "src/db/client.ts", "next.config.ts"]),
    );
  });

  it("nothing public or internal imports admin/ (direct or transitive)", () => {
    const violations = findViolations(ROOT, publicEntries(ROOT), intoAdmin(ROOT));
    expect(chains(ROOT, violations)).toEqual([]);
  });

  it("nothing in admin/ reaches src/ (direct or transitive)", () => {
    const entries = listSourceFiles(ROOT)
      .filter((f) => isInside(f, join(ROOT, "admin")))
      .filter((f) => !ADMIN_FILES_ALLOWED_TO_REACH_SRC.includes(rel(ROOT, f)));
    expect(chains(ROOT, findViolations(ROOT, entries, intoSrc(ROOT)))).toEqual([]);
    expect(chains(ROOT, findViolations(ROOT, adminEntries(ROOT), intoSrc(ROOT)))).toEqual([]);
  });

  it("no file under admin/ imports the database driver or an ORM (only admin/lib/data may, later)", () => {
    const offenders = listSourceFiles(ROOT)
      .filter((f) => isInside(f, join(ROOT, "admin")))
      .filter((f) => !isInside(f, join(ROOT, "admin", "lib", "data")))
      .filter((f) =>
        extractSpecifiers(readFileSync(f, "utf8")).some((s) => DATABASE_DRIVER.test(`"${s}"`)),
      )
      .map((f) => rel(ROOT, f));
    expect(offenders).toEqual([]);
  });

  it("admin/ does not import from the public app, tests or scripts", () => {
    for (const file of listSourceFiles(ROOT).filter((f) => isInside(f, join(ROOT, "admin")))) {
      for (const specifier of extractSpecifiers(readFileSync(file, "utf8"))) {
        expect(specifier, rel(ROOT, file)).not.toMatch(/(^|\/)(src|tests|scripts)(\/|$)/);
      }
    }
  });

  it("only the files that need the environment read process.env", () => {
    const allowed = [
      "admin/instrumentation.ts",
      "admin/lib/data/session.ts",
      "admin/next.config.ts",
      "admin/proxy.ts",
    ];
    const readers = listSourceFiles(ROOT)
      .filter((f) => isInside(f, join(ROOT, "admin")))
      .filter((f) =>
        /\bprocess\.env\b/.test(
          readFileSync(f, "utf8")
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/^\s*\/\/.*$/gm, ""),
        ),
      )
      .map((f) => rel(ROOT, f))
      .sort();
    expect(readers).toEqual(allowed);
  });

  it("modules of the data layer that touch the framework or the database carry the server-only marker", () => {
    const files = listSourceFiles(ROOT, join(ROOT, "admin", "lib", "data"));
    expect(files.map((f) => basename(f)).sort()).toEqual(["dal-core.ts", "session.ts"]);
    for (const file of files.filter((f) => basename(f) !== "dal-core.ts")) {
      expect(readFileSync(file, "utf8"), basename(file)).toMatch(/^import "server-only";/m);
    }
  });

  it("the public configuration does not mention the administrative application", () => {
    for (const file of [
      "next.config.ts",
      "src/lib/site.ts",
      "src/app/robots.ts",
      "src/app/sitemap.ts",
    ]) {
      expect(readFileSync(join(ROOT, file), "utf8"), file).not.toMatch(/admin/i);
    }
  });
});

describe("admin isolation: the detector itself works (synthetic projects)", () => {
  const created: string[] = [];
  afterEach(() => {
    for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true });
  });
  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "mg-admin-arch-"));
    created.push(root);
    for (const [path, content] of Object.entries({
      "src/lib/x.ts": "export const x = 1;\n",
      "admin/lib/y.ts": "export const y = 1;\n",
      ...files,
    })) {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return root;
  }
  const adminToSrc = (root: string) =>
    chains(root, findViolations(root, adminEntries(root), intoSrc(root)));
  const srcToAdmin = (root: string) =>
    chains(root, findViolations(root, publicEntries(root), intoAdmin(root)));

  it("accepts a clean project", () => {
    const root = project({
      "admin/app/page.tsx": 'import { y } from "../lib/y";\nexport default y;\n',
      "src/app/page.tsx": 'import { x } from "../lib/x";\nexport default x;\n',
    });
    expect(adminToSrc(root)).toEqual([]);
    expect(srcToAdmin(root)).toEqual([]);
  });

  it.each([
    [
      "a relative import",
      { "admin/app/page.tsx": 'import { x } from "../../src/lib/x";\nexport default x;\n' },
    ],
    ["the @/ alias", { "admin/app/page.tsx": 'import { x } from "@/lib/x";\nexport default x;\n' }],
    [
      "a dynamic import",
      { "admin/app/page.tsx": 'export default async () => (await import("../../src/lib/x")).x;\n' },
    ],
    ["a re-export", { "admin/app/page.tsx": 'export * from "../../src/lib/x";\n' }],
    [
      "a type-only import",
      { "admin/app/page.tsx": 'import type { x } from "../../src/lib/x";\nexport default 1;\n' },
    ],
    [
      "a transitive path through admin/lib/data",
      {
        "admin/app/page.tsx": 'import { d } from "../lib/data/d";\nexport default d;\n',
        "admin/lib/data/d.ts": 'import { x } from "../../../src/lib/x";\nexport const d = x;\n',
      },
    ],
    [
      "a route handler",
      {
        "admin/app/api/r/route.ts":
          'import { x } from "../../../../src/lib/x";\nexport const GET = () => x;\n',
      },
    ],
    [
      "the proxy",
      { "admin/proxy.ts": 'import { x } from "../src/lib/x";\nexport const proxy = () => x;\n' },
    ],
    [
      "instrumentation",
      {
        "admin/instrumentation.ts":
          'import { x } from "../src/lib/x";\nexport const register = () => x;\n',
      },
    ],
    [
      "next.config",
      { "admin/next.config.ts": 'import { x } from "../src/lib/x";\nexport default { x };\n' },
    ],
    [
      "a server action",
      {
        "admin/actions/save.ts":
          '"use server";\nimport { x } from "../../src/lib/x";\nexport async function save() { return x; }\n',
      },
    ],
  ] as [string, Record<string, string>][])(
    "flags admin reaching src through %s",
    (_label, files) => {
      expect(adminToSrc(project(files)).length).toBeGreaterThan(0);
    },
  );

  it.each([
    [
      "a relative import from a page",
      { "src/app/page.tsx": 'import { y } from "../../admin/lib/y";\nexport default y;\n' },
    ],
    [
      "a transitive path",
      {
        "src/app/page.tsx": 'import { h } from "../lib/h";\nexport default h;\n',
        "src/lib/h.ts": 'import { y } from "../../admin/lib/y";\nexport const h = y;\n',
      },
    ],
    [
      "next.config",
      { "next.config.ts": 'import { y } from "./admin/lib/y";\nexport default { y };\n' },
    ],
    [
      "a dynamic import",
      { "src/lib/z.ts": 'export const z = () => import("../../admin/lib/y");\n' },
    ],
    ["a service", { "src/services/s.ts": 'export { y } from "../../admin/lib/y";\n' }],
  ] as [string, Record<string, string>][])(
    "flags the public side reaching admin through %s",
    (_label, files) => {
      expect(srcToAdmin(project(files)).length).toBeGreaterThan(0);
    },
  );

  it("reports the chain that reaches the forbidden file", () => {
    const root = project({
      "admin/app/page.tsx": 'import { d } from "../lib/data/d";\nexport default d;\n',
      "admin/lib/data/d.ts": 'import { x } from "../../../src/lib/x";\nexport const d = x;\n',
    });
    expect(adminToSrc(root)).toContain("admin/app/page.tsx > admin/lib/data/d.ts > src/lib/x.ts");
  });

  it("recognises the database driver in the specifiers the rule inspects", () => {
    for (const specifier of ["pg", "pg/lib/x", "drizzle-orm", "drizzle-orm/pg-core"]) {
      expect(DATABASE_DRIVER.test(`"${specifier}"`), specifier).toBe(true);
    }
    for (const specifier of ["pgx", "./pg", "next/server"]) {
      expect(DATABASE_DRIVER.test(`"${specifier}"`), specifier).toBe(false);
    }
  });
});
