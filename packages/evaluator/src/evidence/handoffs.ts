import { readPointer } from "../json.ts";
import { readNaturalHopResult, type HopChoice, type HopSpec } from "../grading/multi-hop.ts";
import type { AgentAnswer, CaseRecord, CheckResult, McpCall } from "../types.ts";

type Observation = { code: string; name: string; field: string; date: string };
type Query = { context: Record<string, unknown>; observations: Observation[] };
const isoDate = /^\d{4}-\d{2}-\d{2}$/u;
const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const unique = (values: string[]) => [...new Set(values)];
const sameSet = (actual: string[], expected: string[]) =>
  actual.length === expected.length && actual.every(value => expected.includes(value));
const plusDays = (day: string, days: number) => {
  const date = new Date(day + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

function successfulQuery(call: McpCall): Query | undefined {
  const wrapper = object(call.result);
  const result = object(wrapper?.result) ?? wrapper;
  const diagnosis = object(result?.structuredContent);
  const evidence = object(diagnosis?.evidence);
  const facts = object(evidence?.analysis)?.facts;
  const context = object(object(call.arguments)?.context);
  if (!context || result?.isError === true || diagnosis?.schema_version !== "mcp.diagnosis.v2" ||
      object(diagnosis.execution)?.business_status !== "ok" ||
      !["fund_history", "fund_selection_tables"].includes(String(evidence?.operation)) || !Array.isArray(facts)) return;
  return { context, observations: facts.flatMap(value => {
    const fact = object(value);
    const entity = object(fact?.entity);
    const date = String(fact?.as_of ?? "");
    return typeof entity?.code === "string" && typeof fact?.field === "string" && isoDate.test(date)
      ? [{ code: entity.code, name: String(entity.name ?? ""), field: fact.field, date }] : [];
  }) };
}

function dateScope(query: Query, choices: HopChoice[], week: boolean): string[] {
  const { as_of, start_date, end_date } = query.context;
  const dates = unique(query.observations.map(fact => fact.date)).sort();
  if (typeof as_of === "string") return dates.includes(as_of) ? [as_of] : [];
  if (typeof start_date !== "string" || typeof end_date !== "string" || !dates.length) return [];
  if (week) {
    return choices.map(choice => choice.value).filter(start =>
      start_date >= start && end_date <= plusDays(start, 6) &&
      dates.every(day => day >= start && day <= plusDays(start, 4)));
  }
  if (start_date === end_date) return dates.includes(start_date) ? [start_date] : [];
  // A comparison anchored to a single date can also use its following NAV disclosure.
  const isNextObservation = dates.length === 2 && dates[0] === start_date && dates[1] === end_date &&
    choices.every(choice => choice.value !== end_date) &&
    query.observations.some(fact => fact.date === end_date && fact.field === "unit_nav");
  return isNextObservation ? [start_date] : [];
}

function fundScope(query: Query, choices: HopChoice[]): string[] {
  if (query.context.fund_code === undefined && query.context.fund_name === undefined) return [];
  const entities = unique(query.observations.map(fact => fact.code));
  if (entities.length !== 1) return [];
  return choices.filter(choice => [choice.value, ...(choice.aliases ?? [])].some(alias =>
    query.observations.some(fact => fact.code === alias || fact.name === alias))).map(choice => choice.value);
}

export function auditDialogueHandoffs(test: CaseRecord, answer: AgentAnswer, calls: McpCall[],
  scoredChecks: CheckResult[]): CheckResult[] {
  const steps = test.gold.multi_hop as HopSpec[] | undefined;
  if (!steps || !answer.turn_answers || steps.some(step => step.response_style !== "natural")) return [];
  const hops = scoredChecks.find(check => check.hops)?.hops;
  const week = test.task.origin.benchmark === "RealFin";
  // Preserve the original cumulative evidence check. A handoff requires a scoped call in the later turn.
  return steps.flatMap((step, index): CheckResult[] => {
    if (!step.input) return [];
    const turn = index + 1;
    const check = { check_id: "trace.handoff_" + turn, target: "trace" as const, method: "conversation_handoff" };
    if (step.input.reference_only) return [{ ...check, status: "not_applicable", detail: "本轮仍比较题面指定的原候选，上一轮选择不改变取数范围。" }];
    const previous = steps[index - 1];
    const picked = hops?.[index - 1]?.observed_result ?? readNaturalHopResult(answer.turn_answers![index - 1], previous.choices);
    if (!picked.length) return [{ ...check, status: "not_applicable", detail: "证据不足。未能从上一轮正文确定唯一的选择范围。" }];
    const evidenceCheck = test.checks.find(item => item.target === "trace" && item.method === "fund_history_evidence" &&
      item.parameters?.through_turn === turn);
    const references: unknown = evidenceCheck && readPointer(test, evidenceCheck.expected_ref);
    const fields = new Set(Array.isArray(references) ? references.map(value => object(value)?.field) : []);
    const entities = new Set(Array.isArray(references) ? references.map(value => object(value)?.entity_id) : []);
    const choiceIds = previous.choices.map(choice => choice.value);
    const isDate = choiceIds.every(value => isoDate.test(value));
    const observed = unique(calls.filter(call => call.turn === turn).flatMap(call => {
      const query = successfulQuery(call);
      if (!query || !query.observations.some(fact => fields.has(fact.field) &&
          (!isDate || entities.has(fact.code)))) return [];
      return isDate ? dateScope(query, previous.choices, week) : fundScope(query, previous.choices);
    })).filter(value => choiceIds.includes(value));
    const previousMark = sameSet(picked, previous.output) ? "上一轮选择符合金标" : "上一轮选择偏离金标";
    const scope = "上轮实际选 " + picked.join("、") + "，本轮明确查询 " + (observed.join("、") || "无");
    const handoff = { previous_choice: picked, gold_choice: previous.output, observed_scope: observed };
    if (sameSet(observed, picked)) return [{
      ...check, status: "pass", detail: "确认接续。" + scope + "。" + previousMark + "。", handoff,
    }];
    if (observed.length && (observed.every(value => !picked.includes(value)) ||
        observed.length === picked.length && observed.some(value => !picked.includes(value)))) return [{
      ...check, status: "fail", detail: "明确错传。" + scope + "。" + previousMark + "。", handoff,
    }];
    return [{
      ...check, status: "not_applicable", detail: "证据不足。" + scope +
        "。累计取证可能来自预查、宽查或复用前轮结果，单独记录。", handoff,
    }];
  });
}
