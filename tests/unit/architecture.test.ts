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

/** Internal code that no route, server action, middleware or instrumentation may reach (item P2). */
function isInternal(root: string) {
  const folders = ["src/domain", "src/services", "src/db", "src/auth", "src/auth-verifier"].map(
    (folder) => join(root, folder),
  );
  // The only exception: the pure link normaliser (no I/O), used by the public submission form.
  const pure = join(root, "src", "domain", "telegram-url.ts");
  return (file: string) => file !== pure && folders.some((folder) => isInside(file, folder));
}

/** Server-side entry points: every file under src/app, middleware/proxy, instrumentation, "use server" files. */
function serverEntries(root: string): string[] {
  const entries = new Set<string>();
  const appDirectory = join(root, "src", "app");
  for (const file of listSourceFiles(root)) {
    const name = basename(file);
    const code = readFileSync(file, "utf8");
    const rel = relative(root, file).replaceAll("\\", "/");
    const isTest = rel.startsWith("tests/") || rel.startsWith("scripts/");
    if (isInside(file, appDirectory)) entries.add(file);
    if (/^(middleware|proxy|instrumentation)\.[cm]?[jt]sx?$/.test(name) && !isTest)
      entries.add(file);
    if (!isTest && hasDirective(code, "use server")) entries.add(file);
    if (/^next\.config\.[cm]?[jt]s$/.test(name)) entries.add(file);
  }
  return [...entries];
}

describe("architecture: internal code is unreachable from routes and server entry points", () => {
  it("finds the real entry points (guards against an empty, vacuous check)", () => {
    const entries = serverEntries(ROOT).map((file) => relative(ROOT, file).replaceAll("\\", "/"));
    expect(entries).toEqual(expect.arrayContaining(["src/app/page.tsx", "src/app/layout.tsx"]));
    expect(entries.length).toBeGreaterThanOrEqual(5);
  });

  it("no route, server action, middleware or instrumentation reaches src/domain, src/services or src/db", () => {
    const violations = findViolations(ROOT, serverEntries(ROOT), isInternal(ROOT));
    const readable = violations.map((v) => v.chain.map((f) => relative(ROOT, f)).join(" -> "));
    expect(readable).toEqual([]);
  });
});

describe("architecture: the detector itself works (synthetic projects)", () => {
  const created: string[] = [];
  afterEach(() => {
    for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "mg-arch-"));
    created.push(root);
    for (const [path, content] of Object.entries(files)) {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return root;
  }
  const scan = (root: string) =>
    findViolations(root, serverEntries(root), isInternal(root)).map((v) =>
      v.chain.map((f) => relative(root, f).replaceAll("\\", "/")).join(" > "),
    );

  const domain = { "src/domain/x.ts": "export const x = 1;\n" };

  it("accepts a clean project", () => {
    const root = project({
      ...domain,
      "src/app/page.tsx": 'import { site } from "../lib/site.ts";\nexport default site;\n',
      "src/lib/site.ts": "export const site = 1;\n",
    });
    expect(scan(root)).toEqual([]);
  });

  it.each([
    [
      "a direct relative import",
      { "src/app/page.tsx": 'import { x } from "../domain/x.ts";\nexport default x;\n' },
    ],
    [
      "the @/ alias",
      { "src/app/page.tsx": 'import { x } from "@/domain/x";\nexport default x;\n' },
    ],
    [
      "a dynamic import",
      { "src/app/page.tsx": 'export default async () => (await import("../domain/x.ts")).x;\n' },
    ],
    [
      "a require call",
      { "src/app/page.tsx": 'const { x } = require("../domain/x.ts");\nexport default x;\n' },
    ],
    ["a re-export", { "src/app/page.tsx": 'export * from "../domain/x.ts";\n' }],
    ["a named re-export", { "src/app/page.tsx": 'export { x as y } from "../domain/x.ts";\n' }],
    [
      "a type-only import",
      { "src/app/page.tsx": 'import type { x } from "../domain/x.ts";\nexport default 1;\n' },
    ],
    [
      "a side-effect import",
      { "src/app/page.tsx": 'import "../domain/x.ts";\nexport default 1;\n' },
    ],
    [
      "a transitive path through a helper",
      {
        "src/app/page.tsx": 'import { h } from "../lib/helper.ts";\nexport default h;\n',
        "src/lib/helper.ts": 'import { x } from "../domain/x.ts";\nexport const h = x;\n',
      },
    ],
    [
      "an index file",
      {
        "src/app/page.tsx": 'import { x } from "../domain";\nexport default x;\n',
        "src/domain/index.ts": 'export { x } from "./x.ts";\n',
      },
    ],
    [
      "a route handler",
      {
        "src/app/api/ping/route.ts":
          'import { x } from "../../../domain/x.ts";\nexport const GET = () => x;\n',
      },
    ],
    [
      "the database layer",
      {
        "src/db/client.ts": "export const db = 1;\n",
        "src/app/page.tsx": 'import { db } from "../db/client.ts";\nexport default db;\n',
      },
    ],
    [
      "a services module",
      {
        "src/services/a.ts": "export const a = 1;\n",
        "src/app/page.tsx": 'import { a } from "../services/a.ts";\nexport default a;\n',
      },
    ],
    [
      "middleware",
      {
        "src/middleware.ts":
          'import { x } from "./domain/x.ts";\nexport const middleware = () => x;\n',
      },
    ],
    [
      "root middleware",
      {
        "middleware.ts":
          'import { x } from "./src/domain/x.ts";\nexport const middleware = () => x;\n',
      },
    ],
    [
      "proxy",
      { "src/proxy.ts": 'import { x } from "./domain/x.ts";\nexport const proxy = () => x;\n' },
    ],
    [
      "instrumentation",
      {
        "src/instrumentation.ts":
          'import { x } from "./domain/x.ts";\nexport const register = () => x;\n',
      },
    ],
    [
      "a server action outside src/app",
      {
        "src/actions/save.ts":
          '"use server";\nimport { x } from "../domain/x.ts";\nexport async function save() { return x; }\n',
      },
    ],
    [
      "a server action with a single-quoted directive",
      {
        "src/actions/save.ts":
          "'use server'\nimport { x } from '../domain/x.ts'\nexport async function save() { return x }\n",
      },
    ],
    [
      "next.config",
      { "next.config.ts": 'import { x } from "./src/domain/x.ts";\nexport default { x };\n' },
    ],
  ] as [string, Record<string, string>][])("flags %s", (_label, files) => {
    const root = project({ ...domain, ...files });
    expect(scan(root).length).toBeGreaterThan(0);
  });

  it("does not flag tests or scripts that use the internal code", () => {
    const root = project({
      ...domain,
      "src/app/page.tsx": "export default 1;\n",
      "tests/unit/x.test.ts": 'import { x } from "../../src/domain/x.ts";\n',
      "scripts/tool.ts": 'import { x } from "../src/domain/x.ts";\n',
    });
    expect(scan(root)).toEqual([]);
  });

  it("reports the chain that reaches the forbidden file", () => {
    const root = project({
      ...domain,
      "src/app/page.tsx": 'import { h } from "../lib/helper.ts";\nexport default h;\n',
      "src/lib/helper.ts": 'import { x } from "../domain/x.ts";\nexport const h = x;\n',
    });
    expect(scan(root)).toEqual(["src/app/page.tsx > src/lib/helper.ts > src/domain/x.ts"]);
  });
});

describe("architecture: import extraction", () => {
  it("finds every import form and ignores comments", () => {
    const code = [
      'import a from "./a";',
      'import { b } from "./b";',
      'import * as c from "./c";',
      'import d, { e } from "./d";',
      'import type { F } from "./f";',
      'import "./side";',
      'export * from "./g";',
      'export { h } from "./h";',
      'const i = await import("./i");',
      'const j = require("./j");',
      '// import { no } from "./comment";',
      '/* import { no2 } from "./block"; */',
      'const url = "https://example.com/not-an-import";',
    ].join("\n");
    expect(extractSpecifiers(code).sort()).toEqual(
      ["./a", "./b", "./c", "./d", "./f", "./side", "./g", "./h", "./i", "./j"].sort(),
    );
  });

  it("detects the use server directive only at statement level", () => {
    expect(hasDirective('"use server";\nexport const a = 1;', "use server")).toBe(true);
    expect(hasDirective("'use server'\nexport const a = 1", "use server")).toBe(true);
    expect(hasDirective('// "use server"\nexport const a = 1;', "use server")).toBe(false);
    expect(hasDirective('const text = "no use server here";', "use server")).toBe(false);
  });
});

const IO_PATTERN =
  /\b(?:fetch|XMLHttpRequest|eval)\b|\bprocess\.|\brequire\(|\bDeno\.|\bglobalThis\.|new Function|\bfs\b|node:/;

describe("architecture: the domain layer stays pure", () => {
  it("the I/O detector recognises what it is meant to forbid", () => {
    for (const sample of [
      'fetch("x")',
      "process.env.X",
      'require("fs")',
      'import fs from "fs"',
      'import x from "node:path"',
      "eval('1')",
      "new Function('1')",
      "globalThis.x",
    ]) {
      expect(IO_PATTERN.test(sample), sample).toBe(true);
    }
    expect(IO_PATTERN.test("const slug = title.normalize('NFD');")).toBe(false);
  });

  const files = listSourceFiles(ROOT, join(ROOT, "src", "domain"));

  it("has the expected modules", () => {
    expect(files.map((f) => basename(f)).sort()).toEqual(
      ["slug-resolution.ts", "slug.ts", "states.ts", "telegram-url.ts"].sort(),
    );
  });

  it("imports only sibling modules and two pure data files, with no packages or node: modules", () => {
    const allowed = new Set(["../db/reserved-slugs.ts", "../db/schema/catalog-values.ts"]);
    for (const file of files) {
      for (const specifier of extractSpecifiers(readFileSync(file, "utf8"))) {
        const ok = specifier.startsWith("./") || allowed.has(specifier);
        expect(ok, `${basename(file)} imports ${specifier}`).toBe(true);
      }
    }
  });

  it("does no I/O: no network, filesystem, process, environment or database access", () => {
    const forbidden = IO_PATTERN;
    for (const file of files) {
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(forbidden.test(code), basename(file)).toBe(false);
    }
  });
});

describe("architecture: the services layer stays internal and bounded", () => {
  const services = listSourceFiles(ROOT, join(ROOT, "src", "services"));

  it("has the expected modules", () => {
    expect(services.map((f) => basename(f)).sort()).toEqual(
      [
        "catalog-moderation.ts",
        "catalog.ts",
        "index.ts",
        "moderation.ts",
        "reports.ts",
        "result.ts",
        "submissions.ts",
        "transaction.ts",
        "two-person-decisions.ts",
        "validation.ts",
        "verification.ts",
      ].sort(),
    );
  });

  it("imports only its own modules, the pure domain, shared constants and pg types", () => {
    // ../auth/actor-type.ts is TYPE-ONLY (no value export): it cannot create an Actor.
    const allowed = new Set(["../db/schema/catalog-values.ts", "pg", "../auth/actor-type.ts"]);
    for (const file of services) {
      for (const specifier of extractSpecifiers(readFileSync(file, "utf8"))) {
        const ok =
          specifier.startsWith("./") ||
          specifier.startsWith("../domain/") ||
          allowed.has(specifier);
        expect(ok, `${basename(file)} imports ${specifier}`).toBe(true);
      }
    }
  });

  it("only imports pg as a type, never creates connections or reads the environment", () => {
    for (const file of services) {
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(code, basename(file)).not.toMatch(/import\s+(?!type\b)[^;]*from\s+["']pg["']/);
      expect(code, basename(file)).not.toMatch(/process\.|new Pool|getDb|createPool|fetch\(|node:/);
    }
  });

  it("the domain never imports the services", () => {
    for (const file of listSourceFiles(ROOT, join(ROOT, "src", "domain"))) {
      for (const specifier of extractSpecifiers(readFileSync(file, "utf8"))) {
        expect(specifier, basename(file)).not.toMatch(/services/);
      }
    }
  });
});

// Stage S3: the authorization primitive and the opaque Actor. The list of entry modules that may
// import the code that CREATES an Actor is EXPLICIT and EMPTY in S3 (there is no route, server action
// or authenticated entry module); it only grows by a reviewed change of this test.
describe("architecture (S3): who may reach authorization and the Actor", () => {
  const AUTHORIZE_IMPORTERS_ALLOWED: string[] = [];
  const rel = (file: string) => relative(ROOT, file).replaceAll("\\", "/");
  const sources = () => listSourceFiles(ROOT).filter((file) => !rel(file).startsWith("tests/"));

  it("only the allowed entry modules import src/auth/authorize.ts (none in S3)", () => {
    const importers = sources()
      .filter((file) => rel(file) !== "src/auth/authorize.ts")
      .filter((file) =>
        extractSpecifiers(readFileSync(file, "utf8")).some((spec) =>
          /(^|\/)authorize(\.ts)?$/.test(spec),
        ),
      )
      .map(rel)
      .sort();
    expect(importers).toEqual(AUTHORIZE_IMPORTERS_ALLOWED);
  });

  it("the Actor type module exports no value, and authorize.ts exports a fixed set (no constructor)", () => {
    const type = readFileSync(join(ROOT, "src/auth/actor-type.ts"), "utf8");
    const exported = [
      ...type.matchAll(
        /^export\s+(declare\s+const|interface|type|class|function|const|let|var)\s+(\w+)/gm,
      ),
    ].map((m) => `${m[1]} ${m[2]}`);
    expect(exported).toEqual(["declare const actorBrand", "interface Actor"]);
    const authorize = readFileSync(join(ROOT, "src/auth/authorize.ts"), "utf8");
    const names = [
      ...authorize.matchAll(
        /^export\s+(?:async\s+)?(?:function|const|class|type|interface)\s+(\w+)/gm,
      ),
    ]
      .map((m) => m[1])
      .sort();
    expect(names).toEqual([
      "AuthorizationResult",
      "actorSessionHash",
      "authorize",
      "authorizeSession",
      "isActor",
    ]);
    expect(authorize).not.toMatch(/^export\s+(default|\{)/m);
    expect(authorize).not.toMatch(/export\s+class\s+IssuedActor/);
  });

  it("nothing outside src/auth, src/auth-verifier and src/services imports src/auth (routes, lib, domain, db stay free of authentication)", () => {
    const offenders = sources()
      .filter(
        (file) =>
          !/^src\/(auth|auth-verifier|services)\//.test(rel(file)) && rel(file).startsWith("src/"),
      )
      .filter((file) =>
        extractSpecifiers(readFileSync(file, "utf8")).some(
          (spec) => /(^|\/)auth(-verifier)?(\/|$)/.test(spec) || /(^|\/)auth\//.test(spec),
        ),
      )
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("services may only import the Actor TYPE module from src/auth", () => {
    const offenders: string[] = [];
    for (const file of sources().filter((f) => rel(f).startsWith("src/services/"))) {
      for (const spec of extractSpecifiers(readFileSync(file, "utf8"))) {
        if (/(^|\/)auth(\/|$)/.test(spec) && !/actor-type(\.ts)?$/.test(spec))
          offenders.push(`${rel(file)} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("services keep accepting the structural null actor (D10) and no service calls authorize yet", () => {
    for (const file of sources().filter((f) => rel(f).startsWith("src/services/"))) {
      expect(readFileSync(file, "utf8"), rel(file)).not.toMatch(
        /authorizeSession|from "[^"]*authorize/,
      );
    }
  });
});
