// Writes data/adult-catalog.json from the private review sheet. The repository is public: what goes
// into that file is visible to anyone once it is pushed.
//   pnpm adult:import
import { readFileSync, writeFileSync } from "node:fs";
import { adultCatalogueErrors } from "../src/lib/adult/records.ts";
import { approvedEntries } from "../src/lib/adult/review-sheet.ts";

const bytes = readFileSync("imports/adult-revisao.csv");
// Excel may save in the Windows code page instead of UTF-8.
let sheet = bytes.toString("utf8");
if (sheet.includes("\ufffd")) sheet = bytes.toString("latin1");
const { communities } = JSON.parse(readFileSync("imports/adult-rascunho.json", "utf8"));
const { entries, problems } = approvedEntries(sheet, communities);
const catalogue = { communities: entries };
problems.push(...adultCatalogueErrors(catalogue));
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
} else if (entries.length === 0) {
  console.log("Nenhuma linha marcada com sim. Nada foi alterado.");
} else {
  writeFileSync("data/adult-catalog.json", `${JSON.stringify(catalogue, null, 2)}\n`);
  console.log(`${entries.length} comunidades aprovadas gravadas em data/adult-catalog.json.`);
}
