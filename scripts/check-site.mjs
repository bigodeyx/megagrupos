// Read-only check of a running copy of the site, local or published. It only sends GET requests.
// Usage: node scripts/check-site.mjs <base-url> <on|off> [previous-git-ref]
//   on|off: whether indexing is expected. previous-git-ref: a commit with an older catalogue, so
//   that every entry removed since then is confirmed to answer 404.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [baseArg, mode, previous] = process.argv.slice(2);
if (!baseArg || !["on", "off"].includes(mode)) {
  console.error("Usage: node scripts/check-site.mjs <base-url> <on|off> [previous-git-ref]");
  process.exit(1);
}
const base = new URL(baseArg).origin;
const PUBLIC = "https://megagrupos.com";
const read = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
const catalog = read("data/catalog.json");
const blocked = new Set(read("data/blocked.json"));
const path = (c) => `/${c.type === "group" ? "grupo" : "canal"}/${c.slug}`;

const problems = [];
const check = (ok, message) => ok || problems.push(message);
const get = async (route) => {
  const response = await fetch(base + route, { redirect: "manual" });
  return { status: response.status, headers: response.headers, body: await response.text() };
};
const tag = (html, pattern) => html.match(pattern)?.[1];

const robots = (await get("/robots.txt")).body;
const sitemap = [...(await get("/sitemap.xml")).body.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
  (m) => m[1],
);
if (mode === "on") {
  check(/^Allow: \/$/m.test(robots), "robots.txt does not allow crawling");
  check(robots.includes(`Sitemap: ${PUBLIC}/sitemap.xml`), "robots.txt lacks the sitemap");
  check(sitemap.length > 0, "the sitemap is empty");
  check(new Set(sitemap).size === sitemap.length, "the sitemap repeats an address");
} else {
  check(/^Disallow: \/$/m.test(robots), "robots.txt does not block crawling");
  check(sitemap.length === 0, "the sitemap should be empty");
}

// Every published entry, whether or not it is in the sitemap.
const wanted = new Set(mode === "on" ? sitemap.map((url) => new URL(url).pathname) : ["/"]);
for (const community of catalog.communities) wanted.add(path(community));
for (const url of sitemap) check(url.startsWith(`${PUBLIC}/`) || url === PUBLIC, `foreign ${url}`);
const hidden = new Set(catalog.communities.filter((c) => c.indexPolicy === "noindex").map(path));

const titles = new Map();
for (const route of wanted) {
  const { status, headers, body } = await get(route);
  if (status !== 200) {
    problems.push(`${route}: status ${status}`);
    continue;
  }
  const meta = tag(body, /<meta name="robots" content="([^"]*)"/) ?? "";
  const noindex = `${meta} ${headers.get("x-robots-tag") ?? ""}`.includes("noindex");
  const canonical = tag(body, /<link rel="canonical" href="([^"]*)"/);
  if (mode === "off") {
    check(noindex, `${route}: indexable while indexing is off`);
  } else {
    check(noindex === hidden.has(route), `${route}: ${noindex ? "unexpected" : "missing"} noindex`);
    check(
      canonical?.replace(/\/$/, "") === `${PUBLIC}${route}`.replace(/\/$/, ""),
      `${route}: canonical ${canonical}`,
    );
    check(
      !hidden.has(route) || !sitemap.includes(`${PUBLIC}${route}`),
      `${route}: noindex in sitemap`,
    );
    const title = tag(body, /<title>([^<]*)<\/title>/);
    check(title, `${route}: no title`);
    if (!noindex) {
      check(!titles.has(title), `${route}: same title as ${titles.get(title)}`);
      titles.set(title, route);
    }
  }
  for (const [, username] of body.matchAll(/https:\/\/t\.me\/([A-Za-z0-9_]{5,32})/g)) {
    const hash = createHash("sha256").update(username.toLowerCase()).digest("hex");
    check(!blocked.has(hash), `${route}: links to a blocked address`);
  }
}

if (previous) {
  const current = new Set(catalog.communities.map(path));
  const older = execFileSync("git", ["show", `${previous}:data/catalog.json`], {
    encoding: "utf8",
  });
  const removed = JSON.parse(older)
    .communities.map(path)
    .filter((route) => !current.has(route));
  for (const route of removed) {
    const { status } = await get(route);
    check(status === 404, `removed entry still answers ${status}: ${route}`);
  }
  console.log(`${removed.length} removed entries checked`);
}
// The adult entry page may answer, but never indexable and, while closed, with nothing to browse.
const entry = await fetch(new URL("/adultos", base));
const html = await entry.text();
check(entry.status === 200, `/adultos: status ${entry.status}, expected 200`);
check(
  (entry.headers.get("x-robots-tag") ?? "").includes("noindex"),
  "/adultos: without the noindex header",
);
check(!/href="\/adultos\/(grupo|canal|categoria)/.test(html), "/adultos: links to adult content");
for (const route of ["/adultos/grupos-18", "/adultos/links-grupos-18", "/painel", "/nao-existe"]) {
  const { status } = await get(route);
  check(status === 404, `${route}: status ${status}, expected 404`);
}

console.log(`${wanted.size} pages, ${sitemap.length} in the sitemap, ${problems.length} problems`);
for (const problem of problems.slice(0, 40)) console.log(`- ${problem}`);
process.exitCode = problems.length ? 1 : 0;
