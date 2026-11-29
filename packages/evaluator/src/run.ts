import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { answerInstructions, parseAnswer } from "./answer.ts";
import { configuredModel, runDsh, type HistoryMessage } from "./dsh/launch.ts";
import { scoreFactual, auditClaims } from "./grading/factual.ts";
import { scoreOpen } from "./grading/open-analysis.ts";
import { scoreFinHopperOriginal } from "./grading/finhopper.ts";
import type { CaseRecord, CheckResult, McpCall } from "./types.ts";
import { FundHistoryDatabase } from "@fund-agent-eval/fund-mcp/history";
import { auditDialogueHandoffs } from "./evidence/handoffs.ts";
import { resolveDsh } from "./dsh/resolve.ts";
import { readPointer } from "./json.ts";

const usage = `Usage: npm run eval -- --batch <directory> --output <directory> [--db <sqlite>] [--dsh <executable>]
       [--case <id> ...] [--limit <count>] [--concurrency <count>] [--timeout-ms <ms>] [--resume]
       [--recording <external JSON>] [--exclude-recorded]
       npm run eval -- --batch <directory> --plan`;

type Runtime = {
  database: string;
  recording?: string;
  useTableQueries: boolean;
  directory: string;
  options: { dshBin?: string; timeoutMs: number };
};
type Scores = { score: number; max_points: 10; checks: CheckResult[] };
type RunResult = {
  schema_version: "topic9.eval_result.v2";
  case_id: string;
  run_id: string;
  evaluation_type: CaseRecord["task"]["evaluation_type"];
  status: "scored" | "agent_error" | "judge_error" | "scoring_error";
  answer_assessment?: Scores;
  [key: string]: unknown;
};

const read = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function write(file: string, value: unknown): void {
  const staged = file + ".tmp";
  writeFileSync(staged, JSON.stringify(value, null, 2) + "\n");
  renameSync(staged, file);
}

export function loadBatch(batch: string): { manifest: string; cases: CaseRecord[] } {
  const manifest = resolve(batch, "题目", "题目清单.json");
  const listing = read<{ case_count: number; cases: Array<{ case_id: string; file: string }> }>(manifest);
  if (listing.case_count !== listing.cases.length) throw new Error("清单题量与记录不符");
  const seen = new Set<string>();
  const cases = listing.cases.map(entry => {
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(entry.case_id) ||
        entry.file !== entry.case_id + ".json" || seen.has(entry.case_id)) {
      throw new Error(`清单题号或文件名无效 ${entry.case_id}`);
    }
    seen.add(entry.case_id);
    const data = read<CaseRecord>(resolve(dirname(manifest), entry.file));
    if (data.schema_version !== "topic9.eval_case.v2" || data.case_id !== entry.case_id ||
        data.checks.reduce((sum, check) => sum + (check.points ?? 0), 0) !== 10) {
      throw new Error(`题目格式或分值无效 ${entry.case_id}`);
    }
    if (data.task.turns !== undefined && (!Array.isArray(data.task.turns) || data.task.turns.length < 2 ||
      data.task.turns[0] !== data.task.question || data.task.turns.some(turn => typeof turn !== "string" || !turn.trim()) ||
      data.task.turns.length !== data.gold.multi_hop?.length || data.task.evaluation_type !== "factual")) {
      throw new Error(`递进问题与逐跳金标不一致 ${entry.case_id}`);
    }
    if (data.checks.some(check => check.parameters?.answer_turn !== undefined &&
      (check.target !== "final_answer" || !Number.isInteger(check.parameters.answer_turn) ||
        check.parameters.answer_turn < 1 || check.parameters.answer_turn > (data.task.turns?.length ?? 0)))) {
      throw new Error(`正文评分轮次无效 ${entry.case_id}`);
    }
    for (const check of data.checks) readPointer(data, check.expected_ref);
    return data;
  });
  return { manifest, cases };
}

function toolMode(test: CaseRecord): "benchmark" | "recorded" {
  return test.task.origin.kind === "real_mcp_replay" ? "recorded" : "benchmark";
}

async function runProgressive(questions: string[], options: Parameters<typeof runDsh>[0]) {
  const history = [...(options.history ?? [])];
  const turns: { turn: number; question: string; answer: string; session_id: string | null; mcp_call_count: number }[] = [];
  const calls: McpCall[] = [];
  const events: unknown[] = [];
  for (const [index, question] of questions.entries()) {
    const turn = index + 1;
    const outputDirectory = resolve(options.outputDirectory, `第${turn}轮`);
    const result = await runDsh({ ...options, question, history, outputDirectory });
    const entry = { turn, question, answer: result.text, session_id: result.sessionId ?? null,
      mcp_call_count: result.calls.length };
    write(resolve(outputDirectory, "对话.json"), entry);
    turns.push(entry);
    calls.push(...result.calls.map(call => ({ ...call, turn })));
    events.push(...result.events.map(event => ({ evaluation_turn: turn, event })));
    history.push({ role: "user", text: question }, { role: "assistant", text: result.text });
  }
  return { text: turns.at(-1)!.answer, calls, events, turns, sessionId: undefined };
}

async function execute(test: CaseRecord, runtime: Runtime): Promise<RunResult> {
  const caseDirectory = resolve(runtime.directory, test.case_id);
  mkdirSync(caseDirectory, { recursive: true });
  const attempt = mkdtempSync(resolve(caseDirectory, "运行-"));
  const mode = toolMode(test);
  const base = {
    schema_version: "topic9.eval_result.v2" as const,
    case_id: test.case_id,
    run_id: test.case_id + "/" + basename(attempt),
    evaluation_type: test.task.evaluation_type,
    tool_mode: mode,
    model_config: configuredModel(),
    question: test.task.question,
  };
  let agent: Awaited<ReturnType<typeof runDsh>> & { turns?: Awaited<ReturnType<typeof runProgressive>>["turns"] };
  try {
    const options = {
      ...runtime.options, mode, database: runtime.database, recording: runtime.recording, outputDirectory: resolve(attempt, "Agent"),
      question: test.task.question,
      history: (test.task.context as { history?: HistoryMessage[] } | null)?.history,
      systemInstructions: answerInstructions(test, mode === "benchmark" && runtime.useTableQueries),
    };
    agent = test.task.turns ? await runProgressive(test.task.turns, options) : await runDsh(options);
    if (!agent.text.trim()) throw new Error("DSH 未返回可用答复");
  } catch (error) {
    return { ...base, status: "agent_error", error: message(error) };
  }
  const { answer, format } = parseAnswer(agent.text);
  if (agent.turns) answer.turn_answers = agent.turns.map(turn => parseAnswer(turn.answer).answer.answer);
  const run = {
    ...base,
    answer: answer.answer,
    answer_format: format,
    answer_structured: answer,
    answer_raw: agent.text,
    session_id: agent.sessionId ?? null,
    ...(agent.turns && { conversation: { mode: "dsh_history_replay", turns: agent.turns } }),
    trace: {
      mcp_call_count: agent.calls.length,
      tool_calls: agent.calls,
      dsh_events: agent.events,
    },
  };
  let checks: CheckResult[];
  let facts: ReturnType<typeof auditClaims> | undefined;
  try {
    if (test.checks.some(check => check.method === "finhopper_original_judge")) {
      let judged: CheckResult;
      try {
        judged = await scoreFinHopperOriginal(test, answer, async (phase, system, question) => {
          const name = "FinHopper" + phase + "判分";
          const judge = await runDsh({
            ...runtime.options, mode: "judge", database: runtime.database,
            outputDirectory: resolve(attempt, name), systemInstructions: system, question,
          });
          write(resolve(attempt, name, "Judge返回.json"), { text: judge.text, session_id: judge.sessionId ?? null });
          return judge.text;
        });
      } catch (error) {
        return { ...run, status: "judge_error", error: message(error) };
      }
      const traceOnly = { ...test, checks: test.checks.filter(check => check.target === "trace") };
      checks = [judged, ...scoreFactual(traceOnly, answer, agent.calls)];
    } else if (test.task.evaluation_type === "factual") {
      checks = scoreFactual(test, answer, agent.calls);
    } else {
      const hybrid = test.checks.some(check => check.method === "open_prose_nav_numbers" || check.method === "answer_prose_open_metrics" ||
        check.method === "answer_capture_open_facts");
      if (test.checks.some(check => check.method === "factual_claims_match")) facts = auditClaims(test, answer);
      try {
        const judged = await scoreOpen(test, answer, async prompt => {
          const judge = await runDsh({
            ...runtime.options, mode: "judge", database: runtime.database,
            outputDirectory: resolve(attempt, "Judge"), systemInstructions: "", question: prompt,
          });
          write(resolve(attempt, "Judge返回.json"), { text: judge.text, session_id: judge.sessionId ?? null });
          return judge.text;
        }, agent.calls);
        checks = [judged];
        if (hybrid || test.checks.some(check => check.target === "trace")) {
          checks = [...scoreFactual({ ...test, checks: test.checks.filter(check => check.target === "trace" || (hybrid && check.method !== "llm_rubric")) },
            answer, agent.calls), judged];
        }
      } catch (error) {
        return { ...run, status: "judge_error", error: message(error), fact_audit: facts };
      }
    }
    const markable = checks.filter(check => check.target === "final_answer" && check.points !== undefined);
    if (markable.reduce((sum, check) => sum + (check.points ?? 0), 0) !== 10 ||
        markable.some(check => check.status === "error" || !Number.isFinite(check.earned) ||
          check.earned! < 0 || check.earned! > check.points!)) {
      throw new Error("评分器未为全部计分项返回合法分数");
    }
    const score = Math.round(markable.reduce((sum, item) => sum + (item.earned ?? 0), 0) * 1e9) / 1e9;
    return {
      ...run,
      status: "scored",
      answer_assessment: { score, max_points: 10, checks: markable },
      ...(facts && { fact_audit: facts }),
      trace_assessment: [
        ...checks.filter(check => check.target === "trace"),
        ...auditDialogueHandoffs(test, answer, agent.calls, checks),
      ],
    };
  } catch (error) {
    return { ...run, status: "scoring_error", error: message(error) };
  }
}

async function runBatch(cases: CaseRecord[], runtime: Runtime, concurrency: number): Promise<RunResult[]> {
  const rows: RunResult[] = [];
  let next = 0;
  let completed = 0;
  async function worker() {
    while (next < cases.length) {
      const index = next++;
      const test = cases[index];
      const resultFile = resolve(runtime.directory, test.case_id, "结果.json");
      let result = existsSync(resultFile) ? read<RunResult>(resultFile) : undefined;
      if (result?.status !== "scored") {
        result = await execute(test, runtime);
        const attempt = result.run_id.split("/")[1];
        write(resolve(runtime.directory, test.case_id, attempt, "结果.json"), result);
        write(resultFile, result);
      }
      rows[index] = result;
      completed += 1;
      console.error(`[${completed}/${cases.length}] ${test.case_id} ${result.answer_assessment?.score ?? result.status}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(cases.length, concurrency) }, worker));
  return rows;
}

function positiveInteger(value: string | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  const integer = Number(value);
  if (!Number.isSafeInteger(integer) || integer <= 0) throw new Error(`${label} 需要正整数`);
  return integer;
}

export async function runCli(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: {
    batch: { type: "string" }, output: { type: "string" }, dsh: { type: "string" },
    db: { type: "string" }, recording: { type: "string" },
    case: { type: "string", multiple: true }, limit: { type: "string" },
    concurrency: { type: "string" }, "timeout-ms": { type: "string" },
    resume: { type: "boolean" }, plan: { type: "boolean" }, help: { type: "boolean" },
    "exclude-recorded": { type: "boolean" },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.batch) throw new Error(usage);
  const batch = resolve(values.batch);
  const { manifest, cases: all } = loadBatch(batch);
  const byId = new Map(all.map(test => [test.case_id, test]));
  const chosen = values.case ? [...new Set(values.case)].map(id => {
    const test = byId.get(id);
    if (!test) throw new Error(`题库没有题号 ${id}`);
    return test;
  }) : all;
  const eligible = values["exclude-recorded"]
    ? chosen.filter(test => toolMode(test) !== "recorded" && test.task.origin.kind !== "mcp_capture_adapted")
    : chosen;
  const cases = eligible.slice(0, positiveInteger(values.limit, eligible.length, "--limit"));
  if (!cases.length) throw new Error("没有选中的评测题");
  if (values.plan) {
    console.log(JSON.stringify(cases.map(test => ({
      case_id: test.case_id, evaluation_type: test.task.evaluation_type, tool_mode: toolMode(test),
      ...(test.task.turns && { turn_count: test.task.turns.length }),
    })), null, 2));
    return;
  }
  if (!values.output) throw new Error(usage);
  const database = resolve(values.db ?? resolve(batch, "虚拟基金库.sqlite"));
  const recording = values.recording ? resolve(values.recording) : undefined;
  if (!recording && cases.some(test => toolMode(test) === "recorded")) {
    throw new Error("Replay cases require --recording <external JSON> or --exclude-recorded.");
  }
  const history = FundHistoryDatabase.openIfSupported(database);
  history?.close();
  const dshBin = await resolveDsh(values.dsh);
  const runtime = {
    database,
    recording,
    useTableQueries: history !== undefined,
    directory: resolve(values.output),
    options: { dshBin, timeoutMs: positiveInteger(values["timeout-ms"], 120_000, "--timeout-ms") },
  };
  const concurrency = positiveInteger(values.concurrency, 3, "--concurrency");
  const fingerprint = {
    manifest: hash(manifest),
    case_records: createHash("sha256").update(JSON.stringify(all)).digest("hex"),
    database: hash(runtime.database),
    ...(recording && { recording: hash(recording) }),
    dsh: dshBin,
    model_config: configuredModel(),
  };
  const metadata = resolve(runtime.directory, "运行配置.json");
  mkdirSync(runtime.directory, { recursive: true });
  if (readdirSync(runtime.directory).length) {
    if (!values.resume || !existsSync(metadata) ||
        JSON.stringify(read(metadata)) !== JSON.stringify(fingerprint)) {
      throw new Error("结果目录已有内容，续跑需要 --resume 和相同题库、数据库及 DSH 入口");
    }
  } else {
    write(metadata, fingerprint);
  }
  const results = await runBatch(cases, runtime, concurrency);
  const types = ["factual", "open_analysis"] as const;
  const scoredCount = results.filter(row => row.status === "scored").length;
  const totalPoints = results.reduce((sum, row) => sum + (row.answer_assessment?.score ?? 0), 0);
  const bySource = Object.groupBy(results, (_, index) =>
    String(cases[index].task.origin.benchmark ?? "公司录制"));
  const summary = {
    case_count: results.length,
    scored: scoredCount,
    final_score: scoredCount === results.length ? Number((totalPoints / 10).toFixed(10)) : null,
    final_max_points: results.length,
    breakdown: Object.fromEntries(types.map(kind => {
      const group = results.filter(row => row.evaluation_type === kind);
      const scored = group.filter(row => row.answer_assessment !== undefined);
      const total = scored.reduce((sum, row) => sum + row.answer_assessment!.score, 0);
      return [kind, { count: group.length, scored: scored.length, points: total, max_points: scored.length * 10 }];
    })),
    by_source: Object.fromEntries(Object.entries(bySource).map(([source, group]) => {
      const rows = group!;
      const scored = rows.filter(row => row.status === "scored");
      const total = scored.reduce((sum, row) => sum + row.answer_assessment!.score, 0);
      return [source, { count: rows.length, scored: scored.length, average_out_of_10: scored.length ? total / scored.length : null }];
    })),
    results: results.map(item => ({
      case_id: item.case_id, status: item.status, score: item.answer_assessment?.score ?? null,
      file: item.case_id + "/结果.json",
    })),
  };
  write(resolve(runtime.directory, "汇总.json"), summary);
  console.log(JSON.stringify(summary, null, 2));
  if (summary.scored !== summary.case_count) process.exitCode = 1;
}
