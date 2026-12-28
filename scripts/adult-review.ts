// Review screen on this computer only: http://127.0.0.1:3140 . Decisions stay in imports/, which
// is not part of the repository.
//   pnpm adult:review
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Decisions } from "../src/lib/adult/decisions.ts";
import { handleReview, type ReviewState } from "../src/lib/adult/review-app.ts";

const BASE = "imports/adult-base.json";
const DECISIONS = "imports/adult-decisoes.json";
const port = 3140;

const state: ReviewState = {
  base: JSON.parse(readFileSync(BASE, "utf8")),
  decisions: existsSync(DECISIONS)
    ? (JSON.parse(readFileSync(DECISIONS, "utf8")) as Decisions)
    : {},
  token: randomBytes(24).toString("hex"),
  port,
  today: () => new Date().toLocaleDateString("sv-SE"),
  // Written aside and renamed, so that a crash cannot leave half a file.
  save: (decisions) => {
    writeFileSync(`${DECISIONS}.tmp`, JSON.stringify(decisions, null, 2));
    renameSync(`${DECISIONS}.tmp`, DECISIONS);
  },
};

createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 64_000) req.destroy();
  });
  req.on("end", () => {
    const answer = handleReview(state, {
      method: req.method ?? "",
      url: req.url ?? "/",
      host: req.headers.host ?? "",
      body,
    });
    res.writeHead(answer.status, answer.headers).end(answer.body);
  });
}).listen(port, "127.0.0.1", () => {
  console.log(`Revisão: http://127.0.0.1:${port}  (Ctrl+C para encerrar)`);
});
