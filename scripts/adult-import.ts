// Writes data/adult-catalog.json from the approvals given in `pnpm adult:review`. The repository is
// public: what goes into that file is visible to anyone once it is pushed.
//   pnpm adult:import
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { approvedEntries } from "../src/lib/adult/decisions.ts";
import { adultCatalogueErrors } from "../src/lib/adult/records.ts";

const DECISIONS = "imports/adult-decisoes.json";
const decisions = existsSync(DECISIONS) ? JSON.parse(readFileSync(DECISIONS, "utf8")) : {};
const base = JSON.parse(readFileSync("imports/adult-base.json", "utf8"));
const catalogue = { communities: approvedEntries(base, decisions) };
const problems = adultCatalogueErrors(catalogue);
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
} else if (catalogue.communities.length === 0) {
  console.log("Nenhuma comunidade aprovada. Nada foi alterado.");
} else {
  writeFileSync("data/adult-catalog.json", `${JSON.stringify(catalogue, null, 2)}\n`);
  console.log(`${catalogue.communities.length} comunidades aprovadas gravadas.`);
}
