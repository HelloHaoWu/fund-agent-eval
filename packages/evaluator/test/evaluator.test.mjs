import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveDsh } from "../src/dsh/resolve.ts";
import { scoreFactual } from "../src/grading/factual.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const cli = "packages/evaluator/src/cli.ts";
const code = "TEST-FUND";
const date = "2030-01-02";
const value = 1.4321;
const observation = { entity_id: code, field: "unit_nav", period: date, as_of: date, value, unit: "元/份" };
const id = "generated-nav";
const fixture = {
  schema_version: "topic9.eval_case.v2", case_id: id,
  task: { question: "虚构测试基金在指定日期的单位净值是多少？", context: null, evaluation_type: "factual",
    category: "fund_analysis", origin: { kind: "synthetic", source_id: id, source_ref: "generated in test" } },
  fixture: { kind: "synthetic", coverage: "complete_for_case", as_of: date, records: [observation] },
  gold: {
    intent: { scope: { kind: "explicit_entities", entity_ids: [code] }, as_of: date },
    expected_answer: { kind: "facts", facts: [{ ...observation, evidence_ref: "#/fixture/records/0/value" }] }
  },
  checks: [
    { check_id: "answer", target: "final_answer", method: "answer_capture_claim", points: 10,
      expected_ref: "#/gold/expected_answer/facts/0", parameters: { labels: ["单位净值"] } },
    { check_id: "trace", target: "trace", method: "fund_history_evidence", expected_ref: "#/fixture/records" }
  ]
};

function run(args) {
  const child = spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", timeout: 30000, env: {
      ...process.env, TOPIC9_MODEL_PROVIDER: "", TOPIC9_MODEL_API_KEY: "",
      DSH_HOME: join(tmpdir(), "fund-eval-test-no-credentials")
    }
  });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

test("correct answer remains separate from missing query evidence", () => {
  const checks = scoreFactual(fixture, { answer: "单位净值为 " + value + " 元/份。" }, []);
  assert.equal(checks[0].earned, 10);
  assert.equal(checks[1].status, "fail");
});

test("external batch, DSH resolution, real SQLite MCP, grading, and resume", async t => {
  const directory = mkdtempSync(join(tmpdir(), "public-fund-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, "fixture.sqlite");
  const input = join(directory, "observations.jsonl");
  const batch = join(directory, "batch");
  const output = join(directory, "output");
  const cases = join(batch, "题目");
  const binary = join(directory, "dsh");
  mkdirSync(cases, { recursive: true });
  writeFileSync(join(cases, "题目清单.json"), JSON.stringify({case_count:1,cases:[{case_id:id,file:id+".json",recipe:"lookup"}]}));
  writeFileSync(join(cases, id+".json"), JSON.stringify(fixture));
  writeFileSync(input, JSON.stringify({fund_code:code,name:"虚构测试基金",series:"unit_nav",label:"单位净值",unit:"元/份",
    observation_date:date,reported_as_of:date,value,fund_type:"测试类",data_origin:"synthetic"})+"\n");
  run(["tools/data/init-fund-db.ts",database]);
  run(["tools/data/import-observations.ts",database,input]);
  assert.match(run(["tools/data/validate-batch.ts",batch]),/Validated 1 cases/);
  const fakeDsh = [
    "#!/usr/bin/env node",
    'import {readFileSync} from "node:fs";',
    "import {Client} from " + JSON.stringify(import.meta.resolve("@modelcontextprotocol/client")) + ";",
    "import {StdioClientTransport} from " + JSON.stringify(import.meta.resolve("@modelcontextprotocol/client/stdio")) + ";",
    'const args=process.argv.slice(2);',
    'if(args.includes("--version")){console.log("0.1.0");process.exit(0);}',
    'const patch=readFileSync(args[args.indexOf("--patch")+1],"utf8");',
    'const command=JSON.parse(/^\\s+command: (.+)$/m.exec(patch)[1]);',
    'const commandArgs=JSON.parse(/^\\s+args: (.+)$/m.exec(patch)[1]);',
    'const client=new Client({name:"offline-smoke",version:"1"});',
    'await client.connect(new StdioClientTransport({command,args:commandArgs}));',
    'try {',
    '  if((await client.listTools()).tools.length!==6)throw Error("six tools expected");',
    '  const result=await client.callTool({name:"fund_analysis_data",arguments:{question:args.at(-1),context:' +
      JSON.stringify({fund_code:code,series:"unit_nav",start_date:date,end_date:date}) + '}});',
    '  const fact=result.structuredContent.evidence.analysis.facts[0];',
    '  console.log("单位净值为 "+fact.value+" 元/份。");',
    '} finally { await client.close(); }'
  ].join("\n");
  writeFileSync(binary, fakeDsh, { mode: 0o700 });
  assert.equal(await resolveDsh(binary),binary);
  await assert.rejects(resolveDsh(join(directory,"missing-dsh")),/DSH executable not found/);
  assert.equal(JSON.parse(run([cli,"--batch",batch,"--plan"]))[0].case_id,id);
  const args = [cli,"--batch",batch,"--db",database,"--output",output,"--dsh",binary];
  const summary = JSON.parse(run(args));
  assert.equal(summary.final_score,1);
  const result = JSON.parse(readFileSync(join(output,id,"结果.json"),"utf8"));
  assert.equal(result.answer_assessment.score,10);
  assert.equal(result.trace_assessment[0].status,"pass");
  assert.equal(result.trace.mcp_call_count,1);
  assert.deepEqual(JSON.parse(run([...args,"--resume"])),summary);
  assert.equal(JSON.parse(run(["packages/evaluator/src/grading/review.ts",output,batch])).final_score,1);
});
