import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

/**
 * Small static import-graph walker used by the architecture tests. It is deliberately
 * conservative: it over-reports (for example an import inside a comment may be flagged after
 * stripping fails) rather than miss an edge.
 */

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", ".next", "coverage", "dist"]);

export function listSourceFiles(root: string, directory: string = root): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    if (IGNORED_DIRECTORIES.has(name) || name.startsWith(".next")) continue;
    const path = join(directory, name);
    if (statSync(path).isDirectory()) files.push(...listSourceFiles(root, path));
    else if (SOURCE_EXTENSIONS.includes(extname(name))) files.push(path);
  }
  return files;
}

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** Module specifiers: static imports, side-effect imports, re-exports, dynamic import() and require(). */
export function extractSpecifiers(code: string): string[] {
  const clean = stripComments(code);
  const found = new Set<string>();
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\w*${}\s,]+?)\s+from\s*["'`]([^"'`]+)["'`]/g,
    /\bimport\s*["'`]([^"'`]+)["'`]/g,
    /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s*from\s*["'`]([^"'`]+)["'`]/g,
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
    /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of clean.matchAll(pattern)) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found];
}

export function hasDirective(code: string, directive: "use server" | "use client"): boolean {
  return new RegExp(`^\\s*["']${directive}["'];?`, "m").test(stripComments(code));
}

function candidates(base: string): string[] {
  const list = [base];
  for (const ext of SOURCE_EXTENSIONS) list.push(base + ext);
  for (const ext of SOURCE_EXTENSIONS) list.push(join(base, "index" + ext));
  return list;
}

/** Resolves a specifier to a project file, or null for external packages and unresolvable paths. */
export function resolveSpecifier(from: string, specifier: string, root: string): string | null {
  let base: string | null = null;
  if (specifier.startsWith(".")) base = resolve(dirname(from), specifier);
  else if (specifier.startsWith("@/")) base = resolve(root, "src", specifier.slice(2));
  if (base === null) return null;
  return candidates(base).find((file) => existsSync(file) && statSync(file).isFile()) ?? null;
}

export function isInside(file: string, directory: string): boolean {
  const rel = relative(directory, file);
  return rel !== "" && !rel.startsWith("..") && !resolve(rel).startsWith(sep + sep);
}

export interface Violation {
  entry: string;
  forbidden: string;
  chain: string[];
}

/**
 * Walks the import graph from the given entry files and reports every forbidden file that is
 * reachable, with the chain of imports that reaches it.
 */
export function findViolations(
  root: string,
  entries: string[],
  isForbidden: (file: string) => boolean,
): Violation[] {
  const violations: Violation[] = [];
  for (const entry of entries) {
    const seen = new Set<string>([entry]);
    const queue: string[][] = [[entry]];
    while (queue.length > 0) {
      const chain = queue.shift() as string[];
      const file = chain[chain.length - 1] as string;
      const code = readFileSync(file, "utf8");
      for (const specifier of extractSpecifiers(code)) {
        const target = resolveSpecifier(file, specifier, root);
        if (target === null || seen.has(target)) continue;
        seen.add(target);
        const next = [...chain, target];
        if (isForbidden(target)) violations.push({ entry, forbidden: target, chain: next });
        else queue.push(next);
      }
    }
  }
  return violations;
}
