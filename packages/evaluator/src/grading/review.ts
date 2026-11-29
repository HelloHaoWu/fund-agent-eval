import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseAnswer } from "../answer.ts";
import { auditClaims, scoreFactual } from "./factual.ts";
import { verifyJudgeResponse } from "./open-analysis.ts";
import { scoreFinHopperOriginal } from "./finhopper.ts";
import { auditDialogueHandoffs } from "../evidence/handoffs.ts";
import type { CaseRecord, CheckResult, McpCall } from "../types.ts";

type SavedRun = {
  case_id: string;
  run_id: string;
  status: string;
  answer_raw?: string;
  conversation?: { turns: { question: string; answer: string }[] };
  answer_assessment?: { score: number };
  trace?: { tool_calls: McpCall[] };
  error?: string;
};

const read = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const round = (value: number) => Math.round(value * 1e9) / 1e9;

function total(checks: CheckResult[]): number {
  const marked = checks.filter(check => check.target === "final_answer" && check.points !== undefined);
  if (marked.reduce((sum, check) => sum + (check.points ?? 0), 0) !== 10 ||
      marked.some(check => !Number.isFinite(check.earned) || check.status === "error" ||
        check.earned! < 0 || check.earned! > check.points!)) {
    throw new Error("部分计分项缺少有效分数");
  }
  return round(marked.reduce((sum, check) => sum + (check.earned ?? 0), 0));
}

async function reviewCase(runDirectory: string, test: CaseRecord, operation: string) {
  const originalFile = resolve(runDirectory, test.case_id, "结果.json");
  const run = read<SavedRun>(originalFile);
  if (run.case_id !== test.case_id) throw new Error(`运行记录题号不一致 ${test.case_id}`);
  const base = {
    case_id: test.case_id,
    case_type: test.task.evaluation_type,
    operation,
    original_ref: "./" + test.case_id + "/结果.json",
    original_status: run.status,
    original_score: run.answer_assessment?.score ?? null,
    run_id: run.run_id,
  };
  if (!run.answer_raw) return { ...base, status: "unscored", score: null, error: run.error ?? "没有完成模型作答" };
  const parsed = parseAnswer(run.answer_raw);
  try {
    if (test.task.turns) {
      const turns = run.conversation?.turns;
      if (!turns || JSON.stringify(turns.map(turn => turn.question)) !== JSON.stringify(test.task.turns)) {
        throw new Error("保存的递进对话与题目轮次不一致");
      }
      parsed.answer.turn_answers = turns.map(turn => parseAnswer(turn.answer).answer.answer);
    }
    const calls = run.trace?.tool_calls ?? [];
    let reviews: CheckResult[];
    if (test.checks.some(check => check.method === "finhopper_original_judge")) {
      const attempt = judgeAttempt(runDirectory, test, run);
      const judged = await scoreFinHopperOriginal(test, parsed.answer, async phase =>
        read<{ text: string }>(resolve(attempt, "FinHopper" + phase + "判分", "Judge返回.json")).text);
      const traceOnly = { ...test, checks: test.checks.filter(check => check.target === "trace") };
      reviews = [judged, ...scoreFactual(traceOnly, parsed.answer, calls)];
    } else {
      reviews = test.task.evaluation_type === "factual"
        ? scoreFactual(test, parsed.answer, calls)
        : reviewOpen(runDirectory, test, run, parsed);
    }
    reviews.push(...auditDialogueHandoffs(test, parsed.answer, calls, reviews));
    const score = total(reviews);
    return {
      ...base,
      status: "scored",
      score,
      answer_format: parsed.format,
      checks: reviews,
      ...(test.checks.some(check => check.method === "factual_claims_match") && { fact_audit: auditClaims(test, parsed.answer) }),
    };
  } catch (error) {
    return { ...base, status: "unscored", score: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function judgeAttempt(runDirectory: string, test: CaseRecord, run: SavedRun): string {
  const [caseId, attempt, ...other] = run.run_id.split("/");
  if (caseId !== test.case_id || !/^运行-[A-Za-z0-9]+$/.test(attempt) || other.length) {
    throw new Error("运行记录标识无效");
  }
  return resolve(runDirectory, caseId, attempt);
}

function reviewOpen(runDirectory: string, test: CaseRecord, run: SavedRun, parsed: ReturnType<typeof parseAnswer>) {
  const judge = read<{ text: string }>(resolve(judgeAttempt(runDirectory, test, run), "Judge返回.json"));
  // Both parts come from the same stored response. A quote must occur verbatim within one part.
  const texts = [parsed.answer.answer, ...(parsed.leading_prose ? [parsed.leading_prose] : [])];
  const calls = run.trace?.tool_calls ?? [];
  const analysis = verifyJudgeResponse(test, judge.text, texts, calls);
  if (analysis.points === 10) return [...scoreFactual({ ...test, checks: test.checks.filter(check => check.target === "trace") }, parsed.answer, calls), analysis];
  return [...scoreFactual({ ...test, checks: test.checks.filter(check => check.method !== "llm_rubric") }, parsed.answer, calls), analysis];
}

function breakdown(rows: Awaited<ReturnType<typeof reviewCase>>[]) {
  return Object.fromEntries(["factual", "open_analysis", "lookup", "selection"].map(group => {
    const eligible = rows.filter(row => row.case_type === group || row.operation === group);
    const scored = eligible.flatMap(row => row.score === null ? [] : [row.score]);
    const original = eligible.flatMap(row => row.original_score === null ? [] : [row.original_score]);
    const points = round(scored.reduce((sum, score) => sum + score, 0));
    return [group, {
      count: eligible.length, scored: scored.length, points, max_points: scored.length * 10,
      average: scored.length ? round(points / scored.length) : null,
      full_score: scored.filter(score => score === 10).length,
      original_scored: original.length,
      original_points: round(original.reduce((sum, score) => sum + score, 0)),
    }];
  }));
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { output: { type: "string" } },
  });
  const [directory, batch, ...extra] = positionals;
  const outputName = values.output ?? "评分复核.json";
  if (!directory || !batch || extra.length || basename(outputName) !== outputName || !outputName.endsWith(".json")) {
    throw new Error("Usage: npm run eval:review -- <results directory> <batch directory> [--output <file.json>]");
  }
  const runDirectory = resolve(directory);
  const indexPath = resolve(batch, "题目", "题目清单.json");
  const { cases } = read<{ cases: Array<{ case_id: string; file: string; recipe: string }> }>(indexPath);
  const original = read<{ case_count: number; results?: Array<{ case_id: string }> }>(resolve(runDirectory, "汇总.json"));
  const tests = cases.map(({ case_id, file }) => {
    if (file !== case_id + ".json" || !/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(case_id)) throw new Error("清单题号无效");
    return read<CaseRecord>(resolve(batch, "题目", file));
  });
  const sourceConfig = read<{ model_config: unknown; case_records: string }>(resolve(runDirectory, "运行配置.json"));
  if (createHash("sha256").update(JSON.stringify(tests)).digest("hex") !== sourceConfig.case_records) {
    throw new Error("题库与原始运行的题目指纹不一致");
  }
  const selectedIds = original.results?.map(row => row.case_id)
    ?? (original.case_count === cases.length ? cases.map(row => row.case_id) : []);
  if (!selectedIds.length || selectedIds.length !== original.case_count || new Set(selectedIds).size !== selectedIds.length) {
    throw new Error("原始运行汇总的题目清单不完整或有重复");
  }
  const manifestById = new Map(cases.map((entry, index) => [entry.case_id, { entry, test: tests[index] }]));
  const selected = selectedIds.map(id => {
    const match = manifestById.get(id);
    if (!match) throw new Error("原始运行含题库未收录的题目 " + id);
    return match;
  });
  const rows = await Promise.all(selected.map(({ entry, test }) => reviewCase(runDirectory, test, entry.recipe)));
  const scored = rows.filter(row => row.score !== null).length;
  const points = rows.reduce((sum, row) => sum + (row.score ?? 0), 0);
  const originalPoints = rows.reduce((sum, row) => sum + (row.original_score ?? 0), 0);
  const sources = Object.groupBy(rows, (_, index) => String(selected[index].test.task.origin.benchmark ?? "公司录制"));
  const output = {
    schema_version: "topic9.reviewed_scores.v1",
    model_config: sourceConfig.model_config,
    case_count: rows.length,
    scored,
    changed: rows.filter(row => row.score !== row.original_score).length,
    final_score: scored === rows.length ? round(points / 10) : null,
    original_final_score: rows.every(row => row.original_score !== null) ? round(originalPoints / 10) : null,
    final_max_points: rows.length,
    breakdown: breakdown(rows),
    by_source: Object.fromEntries(Object.entries(sources).map(([source, results]) => {
      const group = results!;
      const scored = group.filter(row => row.score !== null);
      const original = group.filter(row => row.original_score !== null);
      return [source, {
        count: group.length,
        scored: scored.length,
        average_out_of_10: scored.length ? round(scored.reduce((sum, row) => sum + row.score!, 0) / scored.length) : null,
        original_average_out_of_10: original.length ? round(original.reduce((sum, row) => sum + row.original_score!, 0) / original.length) : null,
      }];
    })),
    original_summary: "./汇总.json",
    results: rows,
  };
  const path = resolve(runDirectory, outputName);
  const content = JSON.stringify(output, null, 2) + "\n";
  if (!existsSync(path)) writeFileSync(path, content, { flag: "wx" });
  else if (readFileSync(path, "utf8") !== content) throw new Error("已存在内容不同的评分复核文件");
  console.log(JSON.stringify({ ...output, results: undefined }, null, 2));
  if (scored !== rows.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
