import { resolve } from "node:path";
import { loadBatch } from "../../packages/evaluator/src/run.ts";

const [directory, ...extra] = process.argv.slice(2);
if (!directory || extra.length) throw new Error("Usage: npm run data:validate -- <batch directory>");
const { cases } = loadBatch(resolve(directory));
console.log(`Validated ${cases.length} cases and their check references.`);
