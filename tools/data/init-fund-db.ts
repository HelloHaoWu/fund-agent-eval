import { openSync, closeSync, readFileSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [filename, ...extra] = process.argv.slice(2);
if (!filename || extra.length) throw new Error("Usage: npm run db:init -- <new sqlite path>");
const ddl = readFileSync(new URL("../../schemas/fund-db.sql", import.meta.url), "utf8");
closeSync(openSync(filename, "wx", 0o600));
let database: DatabaseSync | undefined;
try {
  database = new DatabaseSync(filename);
  database.exec(ddl);
} catch (error) {
  database?.close();
  unlinkSync(filename);
  throw error;
}
database.close();
