import { readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [filename, input, ...extra] = process.argv.slice(2);
if (!filename || !input || extra.length) {
  throw new Error("Usage: npm run db:import -- <existing sqlite path> <observations.jsonl>");
}
if (!statSync(filename).isFile()) throw new Error("SQLite path must be an existing file");
const lines = readFileSync(input, "utf8").split(/\r?\n/u);
const database = new DatabaseSync(filename);

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing text field ${field}`);
  return value.trim();
}

function isoDate(value: unknown, field: string): string {
  const text = requiredText(value, field);
  const parsed = new Date(text);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new Error(`Invalid date in ${field}`);
  }
  return text;
}

try {
  if (database.prepare("PRAGMA application_id").get()?.application_id !== 1178159153) {
    throw new Error("The SQLite file does not use schemas/fund-db.sql.");
  }
  database.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;");
  const product = database.prepare("INSERT INTO fund_products VALUES (?, ?) ON CONFLICT DO NOTHING");
  const productName = database.prepare("SELECT name FROM fund_products WHERE fund_code=?");
  const series = database.prepare("INSERT INTO fund_series VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const seriesDefinition = database.prepare("SELECT label, unit FROM fund_series WHERE series=?");
  const observation = database.prepare(`
    INSERT INTO fund_observations VALUES (?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET value=excluded.value
  `);
  const origin = database.prepare(`
    INSERT INTO fund_observation_origins VALUES (?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET reported_as_of=excluded.reported_as_of, data_origin=excluded.data_origin
  `);
  const classification = database.prepare(`INSERT INTO fund_classifications VALUES (?, ?, ?)
    ON CONFLICT DO UPDATE SET fund_type=excluded.fund_type`);

  let count = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      const code = requiredText(row.fund_code, "fund_code");
      const name = requiredText(row.name, "name");
      const id = requiredText(row.series, "series");
      const label = requiredText(row.label, "label");
      const unit = requiredText(row.unit, "unit");
      const source = requiredText(row.data_origin, "data_origin");
      const date = isoDate(row.observation_date, "observation_date");
      const reported = row.reported_as_of == null ? null : isoDate(row.reported_as_of, "reported_as_of");
      const value = row.value;
      if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) {
        throw new Error("value must be text or a finite number");
      }
      product.run(code, name);
      series.run(id, label, unit, source);
      const existingSeries = seriesDefinition.get(id);
      if (productName.get(code)?.name !== name || !existingSeries || existingSeries.label !== label || existingSeries.unit !== unit) {
        throw new Error("Conflicting product name or series definition");
      }
      observation.run(code, id, date, value);
      origin.run(code, id, date, reported, source);
      if (row.fund_type != null) classification.run(code, date, requiredText(row.fund_type, "fund_type"));
      count++;
    } catch (error) {
      throw new Error(`Line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  database.exec("COMMIT;");
  console.log(`Imported ${count} observations.`);
} finally {
  if (database.isTransaction) database.exec("ROLLBACK;");
  database.close();
}
