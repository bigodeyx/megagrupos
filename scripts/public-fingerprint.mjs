// Evidence tool for "no regression on the public site" (S5.0). It builds the PUBLIC app into a
// throwaway dist dir, serves it, and prints a JSON fingerprint: every client chunk (name, size,
// sha256), the response headers of "/", "/robots.txt" and "/sitemap.xml", and the bodies' sha256.
// Usage: node scripts/public-fingerprint.mjs <dist-dir-name> <port> [indexing: on|off]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [distName, portArg, mode = "off"] = process.argv.slice(2);
if (!distName || !portArg) {
  console.error("Usage: node scripts/public-fingerprint.mjs <dist-dir-name> <port> [on|off]");
  process.exit(1);
}
const port = Number(portArg);
process.env.NEXT_DIST_DIR = distName;
process.env.SITE_INDEXING_ENABLED = mode === "on" ? "true" : "false";
process.env.NEXT_PUBLIC_SITE_URL =
  mode === "on" ? "https://megagrupos.example" : `http://localhost:${port}`;
process.env.NEXT_TELEMETRY_DISABLED = "1";
for (const name of ["DATABASE_URL", "DATABASE_URL_APP", "DATABASE_URL_APP_ADMIN"]) {
  delete process.env[name];
}

const require = createRequire(import.meta.url);
execFileSync(process.execPath, [require.resolve("next/dist/bin/next"), "build"], {
  stdio: ["ignore", 2, 2],
  env: process.env,
});

const sha = (data) => createHash("sha256").update(data).digest("hex");
function walk(directory) {
  const files = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}
const staticDirectory = join(process.cwd(), distName, "static");
const chunks = walk(staticDirectory)
  .map((file) => ({
    file: file.slice(staticDirectory.length + 1).replaceAll("\\", "/"),
    size: statSync(file).size,
    sha256: sha(readFileSync(file)),
  }))
  // The build id directory differs per build by design; only its file CONTENT matters.
  .map((entry) => ({
    ...entry,
    file: entry.file.replace(/^(?!chunks\/|media\/)[^/]+\//, "<build-id>/"),
  }))
  .sort((a, b) => a.file.localeCompare(b.file));

const buildId =
  readdirSync(staticDirectory).find((name) => name !== "chunks" && name !== "media") ?? "";
const { default: next } = await import("next");
const app = next({ dev: false, dir: process.cwd(), hostname: "localhost", port });
await app.prepare();
const handle = app.getRequestHandler();
const server = createServer((req, res) => handle(req, res));
await new Promise((resolve) => server.listen(port, resolve));

const responses = {};
for (const path of ["/", "/robots.txt", "/sitemap.xml", "/rota-inexistente"]) {
  const response = await fetch(`http://localhost:${port}${path}`);
  const headers = Object.fromEntries(
    [...response.headers]
      .filter(([k]) => !["date", "etag", "content-length", "last-modified"].includes(k))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const body = Buffer.from(await response.arrayBuffer()).toString("utf8");
  // Next embeds the build id in the HTML; normalise it so equal code gives an equal fingerprint.
  const normalised = body.replaceAll(buildId, "<build-id>");
  if (process.env.FP_DUMP)
    writeFileSync(join(process.env.FP_DUMP, path.replaceAll("/", "_") + ".html"), normalised);
  responses[path] = {
    status: response.status,
    headers,
    bodySha256: sha(normalised),
    bodyBytes: normalised.length,
  };
}
server.close();
rmSync(join(process.cwd(), distName), { recursive: true, force: true });
console.log(JSON.stringify({ mode, chunkCount: chunks.length, chunks, responses }, null, 2));
