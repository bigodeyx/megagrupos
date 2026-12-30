/** Semicolon or comma, as spreadsheet programs save it; quoted fields may hold the separator. */
export function parseSheet(text: string): string[][] {
  const clean = text.replace(/^\ufeff/, "");
  const separator = (clean.split("\n", 1)[0] ?? "").includes(";") ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (clean[i + 1] === '"') field += clean[i++]!;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === separator) {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      rows.push([...row, field.replace(/\r$/, "")]);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length > 0) rows.push([...row, field]);
  return rows;
}
