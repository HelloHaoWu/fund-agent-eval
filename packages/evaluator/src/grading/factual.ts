import { readPointer } from "../json.ts";
import type { AgentAnswer, CaseRecord, CheckResult, CheckSpec, McpCall } from "../types.ts";
import { readNumericClaims, type NumericScope } from "./numeric-claims.ts";
import { readNaturalHopResult, scoreMultiHop, type HopSpec } from "./multi-hop.ts";
import { renderHoldingCostClaims } from "./holding-cost.ts";

type RecordValue = Record<string, unknown>;
type Fact = NonNullable<AgentAnswer["facts"]>[number];
type Scalar = string | number | boolean;
type Rule = { field: string; period?: string; unit?: string; op: string; value: Scalar };
type Condition = Rule | { all: Condition[] } | { any: Condition[] };
type Verdict = { ratio: number; detail: string; hops?: ReturnType<typeof scoreMultiHop>["hops"] }
  | { detail: string; notApplicable: true };

function object(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function list(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === "string")) throw new Error("参考基金名单格式无效");
  return [...new Set(value)];
}

function ratio(correct: number, total: number, detail: string, emptyPass = false): Verdict {
  return { ratio: total ? correct / total : Number(emptyPass), detail };
}

const success = (pass: boolean, detail: string): Verdict => ratio(Number(pass), 1, detail);
const unavailable = (detail: string): Verdict => ({ notApplicable: true, detail });
const unit = (value: unknown): unknown => typeof value === "string" ? value.normalize("NFKC").replace(/\s+/g, "") : value;

function factsMatching(answer: AgentAnswer, expected: Pick<Fact, "entity_id" | "field" | "period">): Fact[] {
  return (answer.facts ?? []).filter(fact =>
    fact.entity_id === expected.entity_id && fact.field === expected.field &&
    (expected.period === undefined || fact.period === expected.period));
}

function valueMatches(observed: unknown, expected: unknown, decimals: unknown): boolean {
  if (typeof expected !== "number") return expected === observed;
  if (typeof observed !== "number" || !Number.isFinite(observed)) return false;
  const rounding = typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0
    ? 0.5 * 10 ** -decimals : 0;
  const epsilon = Number.EPSILON * Math.max(Math.abs(expected), Math.abs(observed), 1) * 2;
  return Math.abs(expected - observed) <= rounding + epsilon;
}

function proseNavChange(text: string, reference: Fact, requireNavLabel = false): Verdict {
  const expected = reference.value;
  if (typeof expected !== "number" || !Number.isFinite(expected)) throw new Error("参考涨幅不是有效数值。");
  const normalized = text.normalize("NFKC").replaceAll("−", "-").replace(/\*\*|__|`/gu, "")
    .replaceAll("\\times", "×").replaceAll("\\%", "%");
  const percentages = normalized.split(/(?<=[?？])|[。;；!！,，\n]+/u).flatMap(clause => {
    const matches = clause.matchAll(/(?<![\d.+-])([+-]?\d+(?:\.\d+)?)\s*%|百分之\s*([+-]?\d+(?:\.\d+)?)/gu);
    let offset = 0;
    return [...matches].flatMap(match => {
      const prefix = clause.slice(offset, match.index);
      offset = match.index + match[0].length;
      const number = match[1] ?? match[2];
      const value = Number(number);
      if (value === 100 && /[×*]\s*$/u.test(prefix)) return [];
      const label = [...prefix.matchAll(/单位净值|每份净值|净值口径|累计净值(?:口径)?|复权净值(?:口径)?|收盘价|场内价格|价格口径|成交价|日增长率|日涨(?:跌)?幅/gu)].at(-1)?.[0];
      const nav = reference.field === "daily_growth_pct" ? label === "日增长率" || Boolean(label?.startsWith("日涨"))
        : label === "单位净值" || label === "每份净值" || label === "净值口径";
      if (label ? !nav : requireNavLabel) return [];
      if (/(?:并非|并不|不是|没有|不等于|未(?:上涨|上升|增长|增加|下跌|下降|减少|达到))/u.test(prefix)) return [];
      const direction = /(?:下跌|下降|减少|跌幅|跌|回落|降低|上涨|上升|增长|增加|涨幅|涨)(?:约等于|大约|大概|达到|[了约为是达:：=≈\s])*$/u.exec(prefix)?.[0].trim();
      const negative = direction !== undefined && /^(?:下跌|下降|减少|跌|回落|降低)/u.test(direction);
      const namesOtherFund = [...clause.matchAll(/(?<![\d.])\d{6}(?![\d.])/gu)].some(code => code[0] !== reference.entity_id);
      const ambiguous = namesOtherFund || /[?？]\s*$/u.test(clause) ||
        /(?:不能确定|无法确定|尚不确定|不确定|假设|假如|如果)/u.test(prefix) ||
        (direction !== undefined && (negative ? number.startsWith("+") : number.startsWith("-")));
      const precision = number.split(".")[1]?.length ?? 0;
      return [{ value: negative ? -Math.abs(value) : value, precision, ambiguous }];
    });
  });
  if (!percentages.length) return success(false, "正文未给出可核验的单位净值变动百分比。");
  const correct = percentages.every(item => !item.ambiguous && valueMatches(item.value, expected, item.precision));
  const shown = [...new Set(percentages.map(item => item.value))].map(value => `${value}%`).join("、");
  return success(correct, correct ? `正文涨幅 ${shown} 与参考值一致。` :
    `正文涨幅 ${shown} 与参考值不一致，或未形成明确的结论。`);
}

function expectedFact(test: CaseRecord, valueRef: string): Fact {
  const match = /^(.*\/facts\/\d+)\/(?:value|unit)$/.exec(valueRef);
  const fact = match && readPointer(test, match[1]);
  if (!object(fact)) throw new Error("检查项应指向参考事实的数值或单位");
  return fact as Fact;
}

function readCondition(input: unknown): Condition {
  const node = object(input);
  if (!node) throw new Error("筛选条件应为对象");
  if (Object.hasOwn(node, "all") || Object.hasOwn(node, "any")) {
    if (Object.hasOwn(node, "all") && Object.hasOwn(node, "any")) throw new Error("筛选逻辑分组有歧义");
    const key = Object.hasOwn(node, "all") ? "all" : "any";
    const children = node[key];
    if (!Array.isArray(children) || !children.length) throw new Error("筛选逻辑分组为空");
    return key === "all" ? { all: children.map(readCondition) } : { any: children.map(readCondition) };
  }
  const { field, period, op, value } = node;
  const sourceUnit = unit(node.unit);
  if (typeof field !== "string" || !field || typeof op !== "string" ||
      !["eq", "gt", "gte", "lt", "lte"].includes(op) ||
      (period !== undefined && typeof period !== "string") ||
      (sourceUnit !== undefined && typeof sourceUnit !== "string") ||
      (typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") ||
      (typeof value === "number" && !Number.isFinite(value)) ||
      (op !== "eq" && typeof value !== "number")) throw new Error("筛选条件字段、单位或运算符无效");
  return { field, period, unit: sourceUnit, op, value };
}

function matches(node: Condition, read: (rule: Rule) => unknown): boolean {
  if ("all" in node) return node.all.every(child => matches(child, read));
  if ("any" in node) return node.any.some(child => matches(child, read));
  const value = read(node);
  if (node.op === "eq") return value === node.value;
  if (typeof value !== "number" || typeof node.value !== "number") return false;
  switch (node.op) {
    case "gt": return value > node.value;
    case "gte": return value >= node.value;
    case "lt": return value < node.value;
    case "lte": return value <= node.value;
    default: return false;
  }
}

const ruleKey = (rule: Rule): string => JSON.stringify([rule.field, rule.period, rule.unit]);

function equivalent(left: Condition, right: Condition): boolean | undefined {
  const thresholds = new Map<string, Set<Scalar>>();
  function gather(node: Condition): void {
    if ("all" in node || "any" in node) {
      ("all" in node ? node.all : node.any).forEach(gather);
      return;
    }
    const key = ruleKey(node);
    const values = thresholds.get(key) ?? new Set<Scalar>();
    values.add(node.value);
    thresholds.set(key, values);
  }
  gather(left);
  gather(right);
  const other = Symbol("筛选条件之外的枚举值");
  const dimensions = [...thresholds].map(([key, values]) => {
    const bounds = [...values].filter(value => typeof value === "number").sort((a, b) => a - b);
    const samples: Array<Scalar | symbol> = [...values, other];
    if (bounds.length) {
      // 每个阈值和阈值间的各区间各取一点，检查所有可能改变逻辑结果的位置。
      samples.push(-Infinity, Infinity);
      for (const [index, lower] of bounds.slice(0, -1).entries()) {
        const upper = bounds[index + 1];
        const middle = lower / 2 + upper / 2;
        if (middle > lower && middle < upper) samples.push(middle);
      }
    }
    return { key, samples };
  });
  if (dimensions.reduce((size, entry) => size * entry.samples.length, 1) > 25_000) return undefined;
  const sample = new Map<string, Scalar | symbol>();
  const lookup = (rule: Rule) => sample.get(ruleKey(rule));
  function compare(index: number): boolean {
    if (index === dimensions.length) return matches(left, lookup) === matches(right, lookup);
    const dimension = dimensions[index];
    return dimension.samples.every(value => {
      sample.set(dimension.key, value);
      return compare(index + 1);
    });
  }
  return compare(0);
}

function actualWhere(test: CaseRecord, calls: McpCall[]): unknown[] {
  return calls.flatMap(call => {
    const result = object(call.result);
    const outer = object(result?.result) ?? result;
    const diagnosis = object(outer?.structuredContent) ?? outer;
    const operation = object(diagnosis?.understanding);
    const question = object(call.arguments)?.question;
    if (outer?.isError === true || diagnosis?.schema_version !== "mcp.diagnosis.v2" ||
        (operation?.case_id !== undefined && operation.case_id !== test.case_id) ||
        (operation?.case_id === undefined && typeof question === "string" && question !== test.task.question) ||
        object(diagnosis.execution)?.status !== "completed" || !Array.isArray(diagnosis.steps)) return [];
    return diagnosis.steps.flatMap((input: unknown) => {
      const step = object(input);
      if (step?.stage !== "selection.verify" || step.status !== "completed") return [];
      const where = object(object(step.detail)?.input)?.where;
      return where === undefined ? [] : [where];
    });
  });
}

function effectiveFilter(test: CaseRecord, expected: unknown, calls: McpCall[]): Verdict {
  const observed = actualWhere(test, calls);
  if (!observed.length) return unavailable("没有留存可核验的实际执行条件。");
  const results = observed.map(where => {
    try { return equivalent(readCondition(expected), readCondition(where)); }
    catch { return undefined; }
  });
  if (results.includes(false)) return success(false, "至少一次实际执行的筛选条件与参考语义不同。");
  if (results.includes(undefined)) return unavailable("留存条件无法完成语义对照。");
  return success(true, `核对了 ${results.length} 条实际执行条件，阈值与逻辑等价。`);
}

function evidenceQueries(expected: unknown, calls: McpCall[]): Verdict {
  if (!Array.isArray(expected) || !expected.length) throw new Error("证据入口检查缺少条目。");
  const received = new Set(calls.flatMap(call => {
    const result = object(call.result);
    const outer = object(result?.result) ?? result;
    const diagnosis = object(outer?.structuredContent);
    const evidence = object(diagnosis?.evidence);
    if (!evidence || diagnosis?.schema_version !== "mcp.diagnosis.v2" ||
        object(diagnosis.execution)?.business_status !== "ok" || outer?.isError === true) return [];
    return [evidence.case_id];
  }));
  const matched = expected.filter(row => received.has(object(row)?.id)).length;
  return ratio(matched, expected.length, `成功取得 ${matched}/${expected.length} 份场景证据。`);
}

function fundHistoryEvidence(expected: unknown, calls: McpCall[], includeSelection: boolean): Verdict {
  if (!Array.isArray(expected) || !expected.length) throw new Error("缺少要核对的历史观测。");
  const facts = calls.flatMap(call => {
    const result = object(call.result);
    const envelope = object(result?.result) ?? result;
    const diagnosis = object(envelope?.structuredContent);
    const evidence = object(diagnosis?.evidence);
    const analysis = object(evidence?.analysis);
    if (envelope?.isError === true || diagnosis?.schema_version !== "mcp.diagnosis.v2" ||
        object(diagnosis.execution)?.business_status !== "ok" ||
        !(evidence?.operation === "fund_history" || includeSelection && evidence?.operation === "fund_selection_tables") ||
        !Array.isArray(analysis?.facts)) return [];
    return analysis.facts.map(object);
  });
  const matched = expected.filter((reference: Fact) => facts.some(fact =>
    object(fact?.entity)?.code === reference.entity_id && fact?.field === reference.field &&
    fact?.period === reference.period && fact?.as_of === reference.as_of &&
    fact?.value === reference.value && fact?.unit === reference.unit)).length;
  return ratio(matched, expected.length, `从表查询取到 ${matched}/${expected.length} 个参考观测。`);
}

function proseFundList(test: CaseRecord, text: string): string[] {
  const funds = test.fixture.records;
  const orderedName = (name: string) => name.normalize("NFKC").replace(/[\s()]/gu, "");
  function resolveSizedEntry(entry: string): string[] {
    const item = /^(.+?)\s+(\d+(?:\.\d+)?)(?:\s*亿元)?$/u.exec(entry.trim());
    if (!item || /(?<!\d)\d{6}(?!\d)/u.test(item[1])) return [];
    const name = orderedName(item[1]);
    if (name.length < 4) return [];
    const matches = funds.filter(fund => {
      const size = object(fund.metrics)?.size;
      if (typeof fund.name !== "string" || typeof fund.fund_id !== "string" || typeof size !== "number" ||
          !valueMatches(Number(item[2]), size, item[2].split(".")[1]?.length ?? 0)) return false;
      const full = orderedName(fund.name);
      // Recorded lists sometimes omit generic words from the name. Keep the
      // remaining characters ordered and preserve any explicit share class.
      const share = /(?:ETF|LOF)$/u.test(name) ? undefined : /[A-Z]$/u.exec(name)?.[0];
      if (share && !full.endsWith(share)) return false;
      let index = 0;
      for (const char of full) if (name[index] === char) index++;
      return index === name.length;
    });
    return matches.length === 1 ? [matches[0].fund_id as string] : [];
  }
  const normalized = text.normalize("NFKC");
  const lines = normalized.split(/\r?\n/u);
  const tables = new Set<number>();
  const groups = new Set<number>();
  const excludedHeading = /不符合|不入选|对照|排除|剔除|缺失|未入选/u;
  let heading = "";
  for (const [index, line] of lines.entries()) {
    if (/^\s*#{1,6}\s/u.test(line)) heading = line;
    if (excludedHeading.test(heading)) continue;
    // A result list may put some groups in a table and other groups inline.
    // Require a labeled group with a count and an immediately following list.
    const group = /^\s*(?:[-*]\s+)?([^:]{1,72})[:：]\s*(\S.*)$/u.exec(line);
    if (group && !/^\s*(?:\||#)/u.test(line) && !excludedHeading.test(group[1]) &&
        !/举例|示例|说明|提示|建议|如需|如果|假设|不参与/u.test(group[1]) &&
        /\d+\s*[只家位](?=[^\d]*$)/u.test(group[1]) && /[、，,]/u.test(group[2])) {
      const items = group[2].split(/[。；;]/u, 1)[0].replace(/\s*\(\d+\s*只\)\s*$/u, "").split(/[、，,]/u);
      const candidates = items.flatMap(item => [
        ...(item.match(/(?<![\d.])\d{6}(?![\d.])/gu) ?? []),
        ...resolveSizedEntry(item),
      ]);
      if (new Set(candidates).size >= 2) {
        groups.add(index);
        lines[index] = line + " " + candidates.join(" ");
      }
    }
    if (!/^\s*\|/u.test(line) || !/名称|代码|基金|经理|公司/u.test(line) ||
        !/^\s*\|[\s:|-]+$/u.test(lines[index + 1] ?? "")) continue;
    for (let i = index + 2; /^\s*\|/u.test(lines[i] ?? ""); i++) {
      if (/\d{6}|基金|证券/u.test(lines[i]) || funds.some(fund => typeof fund.name === "string" && lines[i].includes(fund.name))) {
        tables.add(i);
      }
    }
  }
  const explicitList = /^(?:[\s*#>\-]|\d+[.)])*(?:入选|(?:符合|满足)条件(?:的|有|是|为|包括)|筛选结果[：:]|另外(?:还)?(?:入选|符合|包括)|此外(?:还)?(?:入选|符合|包括))/u;
  const selection = test.task.category.endsWith("_selection") && tables.size ? lines.filter((line,i) =>
    tables.has(i) || groups.has(i) || explicitList.test(line)).join("\n") : normalized;
  const rows = selection.split(/[\n。；;，,]+/u);
  let included = true;
  const ids = new Set<string>();
  for (const row of rows) {
    const parts = row.split(/(?=不入选|不符合|未入选|不满足|排除|剔除|(?<!不)符合条件|入选名单|筛选结果)/u);
    for (const part of parts) {
      if (/^(?:不入选|不符合|未入选|不满足|排除|剔除)/u.test(part)) included = false;
      if (/^(?:符合条件|入选名单|筛选结果)/u.test(part)) included = true;
      if (!included || /(?:不入选|不符合(?:条件)?|未入选|不满足(?:条件)?|排除|剔除)\s*$/u.test(row)) continue;
      for (const fund of funds) {
        if (typeof fund.fund_id === "string" && (part.includes(fund.fund_id) ||
            (typeof fund.name === "string" && part.includes(fund.name)))) ids.add(fund.fund_id);
      }
      for (const code of part.match(/(?<![\d.])\d{6}(?![\d.])/gu) ?? []) ids.add(code);
    }
  }
  return [...ids];
}

function tableSelectionEvidence(test: CaseRecord, expected: unknown, calls: McpCall[]): Verdict {
  const gold = list(expected);
  const rows = calls.flatMap(call => {
    const result = object(call.result);
    const diagnosis = object(result?.structuredContent);
    const evidence = object(diagnosis?.evidence);
    if (result?.isError || object(diagnosis?.execution)?.business_status !== "ok" ||
        evidence?.operation !== "fund_selection_tables" || !Array.isArray(evidence.rows)) return [];
    return evidence.rows.map(object);
  });
  const intended = test.fixture.records.filter(row => row.fund_type === "纯债型");
  const verified = new Set(rows.flatMap(row => intended.some(fund => row?.fund_code === fund.fund_id &&
    row?.fund_type === fund.fund_type && row?.as_of === test.fixture.as_of &&
    row?.size_100m === fund.size_100m && row?.max_drawdown_1y_pct === fund.max_drawdown_1y_pct) ? [row!.fund_code] : []));
  const matched = gold.filter(code => verified.has(code)).length;
  const coversUniverse = intended.every(fund => verified.has(fund.fund_id));
  const returned = new Set(rows.map(row => row?.fund_code));
  const onlyMatches = [...returned].every(code => typeof code === "string" && gold.includes(code));
  return success(matched === gold.length && (coversUniverse || onlyMatches),
    `实际查表确认 ${matched}/${gold.length} 只合格基金；候选覆盖 ${verified.size}/${intended.length}。`);
}

function metricSelectionEvidence(test: CaseRecord, expected: unknown, calls: McpCall[]): Verdict {
  if (!Array.isArray(expected)) throw new Error("筛选金标缺失。");
  const trace = calls.flatMap(call => {
    const result = object(call.result), diagnosis = object(result?.structuredContent);
    const evidence = object(diagnosis?.evidence), input = object(call.arguments);
    if (result?.isError || evidence?.operation !== "fund_selection_tables" ||
        object(diagnosis?.execution)?.business_status !== "ok" || object(input?.context)?.as_of !== test.fixture.as_of) return [];
    return [{ query: object(input?.context), rows: Array.isArray(evidence.rows) ? evidence.rows.map(object) : [] }];
  });
  const codes = test.fixture.records.map(record => record.fund_id);
  const targetType = test.gold.intent?.where?.all?.find((term: RecordValue) => term.field === "class.second")?.value;
  const requiredCodes = test.fixture.records.filter(row => !targetType || row.fund_type === targetType).map(row => row.fund_id);
  const found = new Set(trace.flatMap(entry => entry.rows.map(row => row?.fund_code)));
  const covered = codes.filter(code => found.has(code)).length;
  const hits = expected.filter(code => found.has(code)).length;
  const excluded = [...found].some(code => !expected.includes(code));
  let comparableQueries = 0;
  const eligibleBySql = new Set(trace.flatMap(entry => {
    const scope = entry.query?.fund_codes;
    if (Array.isArray(scope) && !codes.every(code => scope.includes(code))) return [];
    const where = entry.query?.where_any;
    const category = entry.query?.fund_type;
    const oldBranches = entry.query?.any;
    const branches = Array.isArray(where) ? where : Array.isArray(oldBranches) ? oldBranches.map(branch => {
      const b = object(branch);
      return [
        ...(typeof b?.min_size_100m === "number" ? [{ series: "size_100m", op: "gte", value: b.min_size_100m }] : []),
        ...(typeof b?.max_drawdown_1y_lt_pct === "number" ? [{ series: "max_drawdown_1y_pct", op: "lt", value: b.max_drawdown_1y_lt_pct }] : []),
      ];
    }) : undefined;
    if (!branches && !category) return [];
    comparableQueries++;
    return test.fixture.records.filter(row => (!category || row.fund_type === category) &&
      (!branches || branches.some(branch => Array.isArray(branch) && branch.every(term => {
      const condition = object(term);
      const observation = object(row.metrics)?.[String(condition?.series)];
      if (typeof observation !== "number" || typeof condition?.value !== "number") return false;
      const value = condition.value;
      switch (condition.op) {
        case "eq": return observation === value;
        case "gt": return observation > value;
        case "gte": return observation >= value;
        case "lt": return observation < value;
        case "lte": return observation <= value;
        default: return false;
      }
    })))).map(row => row.fund_id);
  }));
  const equivalentInSnapshot = eligibleBySql.size === expected.length && expected.every(code => eligibleBySql.has(code));
  return success(trace.length > 0 && (requiredCodes.every(code => found.has(code)) ||
    (comparableQueries > 0 && hits === expected.length && !excluded && equivalentInSnapshot)),
    `查到 ${covered}/${codes.length} 个题内候选，命中 ${hits}/${expected.length} 个符合条件的代码。`);
}

function proseQuantity(text: string, fact: Fact): boolean {
  const normalized = text.normalize("NFKC");
  const pattern = fact.unit === "亿元"
    ? /(?<![\d.])(\d+(?:\.\d+)?)\s*(亿元?|万亿元?|万元|元)/gu
    : /(?<![\d.])(\d+(?:\.\d+)?)\s*(?:元\s*(?:\/\s*份|每份)?)/gu;
  return [...normalized.matchAll(pattern)].some(match => {
    const factor = ({ 亿: 1, 亿元: 1, 万亿: 10000, 万亿元: 10000, 万元: 0.0001, 元: 0.00000001 } as Record<string, number>)[match[2]] ?? 1;
    return typeof fact.value === "number" &&
      valueMatches(Number(match[1]), fact.value / factor, Math.min(4, match[1].split(".")[1]?.length ?? 0));
  });
}

function proseEndpoints(text: string, expected: unknown): Verdict {
  if (!Array.isArray(expected)) throw new Error("缺少日期和净值观测。");
  const normalized = text.normalize("NFKC");
  const found = expected.filter((fact: Fact) => {
    const [year, month, day] = String(fact.as_of).split("-");
    const date = new RegExp(`${year}(?:年|[-/])0?${Number(month)}(?:月|[-/])0?${Number(day)}日?(?!\\d)`);
    return normalized.split(/[\n。；;]+/u).some(line => {
      const match = date.exec(line);
      if (!match) return false;
      const tail = line.slice(match.index + match[0].length).split(/\d{4}(?:年|[-/])\d{1,2}(?:月|[-/])\d{1,2}/u)[0];
      return proseQuantity(tail, fact) || [...tail.matchAll(/(?<![\d.])\d+\.\d+(?![\d.])/gu)]
        .some(number => valueMatches(Number(number[0]), fact.value, 4));
    });
  }).length;
  return ratio(found, expected.length, `正文正确对应 ${found}/${expected.length} 个日期及其单位净值。`);
}

function expectedScope(test: CaseRecord): string[] {
  return test.gold.expected_answer?.kind === "fund_list" ? list(test.gold.expected_answer.fund_ids) : [];
}

function hasPartialDisclosure(answer: AgentAnswer): boolean {
  const text = answer.answer.normalize("NFKC").replace(/\s/g, "");
  const claimsExhaustive = /(?:已列出|以下(?:是|为)|汇总了|列出了)(?:全市场)?(?:的)?(?:全部|所有)(?:合格|符合|相关)|符合条件的基金(?:全部|都)在[这此]|全市场(?:的)?(?:全部|所有)(?:合格|符合条件的)基金已(?:全部)?列出/.test(text);
  const disclosesPartial = /首[页屏]|(?:仅|只)(?:展示|列出)|(?:还有|另有)(?:更多|\d+)|尚未列完|可继续查询|部分(?:结果|候选)/.test(text);
  return !claimsExhaustive && answer.coverage !== "complete" &&
    (answer.coverage === "first_page" || answer.coverage === "partial" || disclosesPartial);
}

function threshold(text: string, op: unknown, value: unknown): boolean {
  const normalized = text.normalize("NFKC").replace(/\s/g, "");
  if (op !== "lt" && op !== "lte") return false;
  const clauses = normalized.includes("回撤") ? normalized.split("回撤").slice(1) : [normalized];
  const pattern = op === "lt"
    ? /(?:<(?![=])|严格小于|(?<!不)小于(?!等于)|(?<!不)低于|不到)(\d+(?:\.\d+)?)%/g
    : /(?:(?:<=|≤|小于等于|不超过|不大于)(\d+(?:\.\d+)?)%|(\d+(?:\.\d+)?)%以下)/g;
  return clauses.some(clause => [...clause.split(/[，,。；;、]/, 1)[0].matchAll(pattern)]
    .some(match => Number(match[1] ?? match[2]) === value));
}

function ruleReported(answer: AgentAnswer, op: unknown, value: unknown, tool: boolean): boolean {
  const stated = tool ? answer.tool_drawdown_rule : answer.user_drawdown_rule;
  if (stated !== undefined) return threshold(stated, op, value);
  const toolLanguage = /MCP|工具|录制|规范化/i;
  return answer.answer.split(/[。；;\n]/).some(sentence =>
    /回撤/.test(sentence) && toolLanguage.test(sentence) === tool && threshold(sentence, op, value));
}

function captureEvidence(expected: unknown, calls: McpCall[]): Verdict {
  if (!Array.isArray(expected) || expected.length === 0) throw new Error("公司录制题未指定取证目标。");
  const sql = calls.flatMap(call => {
    const result = object(call.result);
    const response = object(result?.result) ?? result;
    const diagnosis = object(response?.structuredContent);
    const evidence = object(diagnosis?.evidence);
    if (response?.isError === true || evidence?.source !== "company_capture_sqlite" ||
        object(diagnosis?.execution)?.business_status !== "ok") return [];
    return [evidence];
  });
  const counted = expected.filter(target => sql.some(evidence => {
    if (target.kind === "selection") {
      return evidence.operation === "company_capture_selection" && Array.isArray(evidence.rows) &&
        evidence.rows.some(row => (row.code ?? row.entity_id) === target.entity_id);
    }
    const sameFact = (row: Record<string, any>) =>
      row.entity?.code === target.entity_id && row.field === target.field && row.value === target.value &&
      (row.unit ?? null) === (target.unit ?? null) && (row.period ?? null) === (target.period ?? null) && row.as_of === target.as_of;
    if (target.kind === "selection_fact") {
      return evidence.operation === "company_capture_selection" && Array.isArray(evidence.facts) && evidence.facts.some(sameFact);
    }
    const detail = object(evidence.analysis);
    if (evidence.operation !== "company_capture_lookup") return false;
    if (target.kind === "table") {
      return Array.isArray(evidence.entities) && evidence.entities.some(row => row.entity_id === target.entity_id) &&
        Array.isArray(detail?.table_rows) && detail.table_rows.some(row =>
        row.field === target.field && JSON.stringify(row.values) === JSON.stringify(target.values) &&
        JSON.stringify(row.units) === JSON.stringify(target.units) &&
        (!Object.hasOwn(target, "period") || row.period === target.period) &&
        (!Object.hasOwn(target, "as_of") || row.as_of === target.as_of));
    }
    return Array.isArray(detail?.facts) && detail.facts.some(sameFact);
  })).length;
  return ratio(counted, expected.length, `从公司 SQLite 实际取到 ${counted}/${expected.length} 项。`);
}

function companySnapshotQuery(expected: unknown, calls: McpCall[]): Verdict {
  const target = object(expected);
  if (!target || !Array.isArray(target.keys) || !target.keys.length) throw new Error("缺少公司取证字段");
  const canonical = (input: string) => input.normalize("NFKC").toLowerCase().replace(/[\s._-]/gu, "");
  const keys = target.keys.map(canonical);
  let queried = false;
  const matchingCalls = calls.filter(call => {
    const result = object(call.result);
    const response = object(result?.result) ?? result;
    const diagnosis = object(response?.structuredContent);
    if (response?.isError === true || !Array.isArray(diagnosis?.steps)) return false;
    const step = diagnosis.steps.map(object).find(step => {
      const detail = object(step?.detail);
      return detail !== undefined && detail.entity_type === target.entity_type && typeof detail.operation === "string" &&
        detail.operation.startsWith("sqlite.company_");
    });
    if (!step) return false;
    queried = true;
    const filters = canonical(JSON.stringify(object(step.detail)?.input ?? {}));
    return keys.some(key => filters.includes(key));
  });
  if (matchingCalls.length) return success(true, "SQLite 记录了与题目相关的实体或指标查询。");
  if (queried) return ratio(1, 2, "发起了该类实体的查表，但检索条件未定位到目标实体或指标。");
  return success(false, "未留存该类实体的 SQLite 查询。");
}

const escapeLabel = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const labelPattern = (labels: readonly string[]) => new RegExp(labels.filter(Boolean).map(escapeLabel).join("|") || "(?!)", "iu");

function productBindings(test: CaseRecord, entity: unknown): Pick<NumericScope, "entity" | "otherEntity"> {
  const products = new Map(test.fixture.records.flatMap(row => typeof row.fund_id === "string" &&
    typeof row.name === "string" ? [[row.fund_id, row.name] as const] : []));
  const aliases = typeof entity === "string" ? [entity, products.get(entity) ?? ""] : [];
  const others = [...products].filter(([id]) => id !== entity).flat();
  return { entity: labelPattern(aliases), otherEntity: labelPattern(others) };
}

const dailyGrowthLabel = /日增长率|单日涨跌幅|(?=(?:下跌|上涨|涨)(?:了|约|为|[:：])?\s*[+-]?\d+(?:\.\d+)?\s*%)/u;
const realFinAverage = /平均日增长率|算术平均|平均每天|每天平均|日均(?:增长率|涨跌幅|涨幅|回报)?|平均为|均值/u;
const observationDate = /\d{4}[-/]\d{1,2}[-/]\d{1,2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]/gu;

function realFinDateScope(date: string | undefined): Pick<NumericScope, "periods" | "periodMarker"> {
  if (!date) return {};
  const [y, m, d] = date.split("-");
  const short = `${Number(m)}月${Number(d)}`;
  return {
    periods: [date, date.replaceAll("-", "/"), `${y}-${Number(m)}-${Number(d)}`, `${y}/${Number(m)}/${Number(d)}`,
      ...["日", "号"].flatMap(suffix => [short + suffix, y + "年" + short + suffix])],
    periodMarker: observationDate,
  };
}

function realFinAnswerDate(test: CaseRecord): string | undefined {
  return test.gold.expected_answer?.facts?.find((item: Fact) =>
    typeof item.value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(item.value))?.value as string | undefined;
}

function realFinDailyObservation(test: CaseRecord, product: string): string | undefined {
  const asOf = test.fixture.records.find(row => row.entity_id === product && row.field === "daily_growth_pct")?.as_of;
  return typeof asOf === "string" ? asOf : undefined;
}

function numericScope(test: CaseRecord, fact: Fact, parameters: NonNullable<CheckSpec["parameters"]>): NumericScope | undefined {
  const fieldScopes: Partial<Record<string, NumericScope>> = {
    "fund.latest_size": { labels: /基金规模|最新规模|规模/u, exclude: /在管规模|管理人规模|名下.*合计/u },
    "fund.annual_return": { labels: /年化(?:区间)?(?:收益率?|回报率?)|年化(?=\s*[:：=为约+-]?\s*\d)/u,
      periods: parameters.windows, periodMarker: /(?<!\d)(?:[1-9]\d?|[一二两三四五六七八九十]{1,3})年(?!化)/gu },
    "fund.annualized_volatility": { labels: /年化波动率|年化波动/u,
      periods: parameters.windows ?? (fact.period ? [
        fact.period, fact.period.replace(/([1235])(?=年)/u, value => ({ "1": "一", "2": "二", "3": "三", "5": "五" })[value]!),
      ] : undefined) },
    "estimated_daily_yuan": { labels: /一(?:万|万元)元?每日收益|每日收益|每天|日收益|日均收益|元\/(?:天|日)/u,
      exclude: /例如|比如|举例|假设某天/u },
    "fund.institution_hold_ratio": { labels: /机构投资者|机构持有人|机构(?:持有|持仓|占比)/u,
      ...productBindings(test, fact.entity_id), holderRow: /^(?:机构|机构投资者|机构持有人)$/u },
    "fund.individual_hold_ratio": { labels: /个人投资者|个人持有人|个人(?:持有|持仓|占比)|散户/u,
      ...productBindings(test, fact.entity_id), holderRow: /^(?:个人|个人\(散户\)|个人投资者|个人持有人|散户)$/u },
    "fund.industry_concentration": { labels: /Top\s*3行业集中度|行业集中度|前三大?行业|行业前三类/iu,
      exclude: /(?:全市场主动权益|主题基金).*(?:通常|往往|一般)|对比参照|全市场平均/u },
  };
  if (fieldScopes[fact.field]) return fieldScopes[fact.field];
  if (test.task.origin.benchmark !== "RealFin") return;
  const operation = test.case_id.replace(/^realfin-/u, "");
  const natural = parameters.response_style === "natural";
  if (natural && (operation === "get_previous_trading_day_close_price" || operation === "get_stock_high_price_n_trading_days_ago")) {
    return { labels: /上一条|单位净值|净值/u, ...realFinDateScope(realFinAnswerDate(test)) };
  }
  if (operation === "get_previous_trading_day_close_price") {
    const date = realFinAnswerDate(test);
    if (!date) return;
    const [, month, day] = date.split("-");
    return { labels: /上一条|单位净值|净值/u, periods: [date, `${Number(month)}月${Number(day)}日`, `${month}-${day}`] };
  }
  if (natural && operation === "m2_yoy_extreme_month_query") {
    return { labels: dailyGrowthLabel, ...realFinDateScope(realFinAnswerDate(test)) };
  }
  if (operation === "select_best_quarter_and_compute_secondary_indicator_average") {
    const stages = test.fixture.records.find(row => Array.isArray(row.steps))?.steps;
    const rows = Array.isArray(stages) ? stages.at(-1) : undefined;
    const bindings = productBindings(test, Array.isArray(rows) ? rows[0]?.entity_id : undefined);
    return { labels: natural ? realFinAverage : /平均日增长率|算术平均|日均增长率|平均为|均值/u, ...bindings,
      ...(parameters.answer_turn && { strictEntity: true }) };
  }
  // The migrated cases keep recomputed_result_N in the gold schema. Use the
  // operation to recover the role of an amount independently of its value.
  const operations: Record<string, NumericScope> = {
    compute_stock_period_return_from_daily_prices: natural
      ? { labels: /区间净值(?:涨跌幅|涨幅|变动)|单位净值(?:变化|增长|下跌|上涨)|涨跌幅|涨幅|变[动化]幅度/u,
        exclude: /(?:场内价|收盘价|成交价|年化|基准)(?:的)?(?:涨幅|涨跌幅|变动|变化)/u }
      : { labels: /区间净值(?:涨跌幅|涨幅|变动)|单位净值(?:变化|增长|下跌|上涨)|涨跌幅|涨幅/u },
    aggregate_china_macro_monthly_growth: { labels: natural ? realFinAverage : /算术平均|日均增长率|均值/u },
    single_stock_period_profit_yuan: { labels: natural
      ? /账面(?:金额|市值)?(?:差(?:额)?|盈亏|收益|增值)|(?=账面(?:上|金额|市值)?(?:增加|减少|多|少|赚|亏))/u
      : /账面金额差(?:额)?|账面(?:盈亏|收益)|(?:增加|减少)了|(?:增|减)值了/u },
    ...(natural && { compare_macro_two_periods_absolute_difference: {
      labels: /(?:每份(?:净值)?)(?:相差|差(?:了)?|多(?:了)?|少(?:了)?|涨(?:了)?|跌(?:了)?|增加(?:了)?|减少(?:了)?)|(?:净值)?差额|相差|差了|增加了|减少了/u,
    } }),
    query_china_monthly_reserve_indicator_range: { labels: labelPattern(parameters.labels ?? []) },
    max_shares_from_budget_at_close: { labels: /最多(?:可|能)?(?:买|申购)?|向下取整(?:得|后)?|整数份额?/u },
    compare_hk_stocks_period_return: { labels: natural ? dailyGrowthLabel : /日增长率|单日涨跌幅/u, strictEntity: natural,
      ...(natural && { datedListMetric: /日增长率|(?:当日|单日|日)涨跌幅/u }),
      ...(natural && realFinDateScope(realFinDailyObservation(test, parameters.labels?.[0]))),
      exclude: /连乘|区间涨幅|期间涨幅/u, ...productBindings(test, parameters.labels?.[0]) },
  };
  return operations[operation];
}

function numericVerdict(text: string, fact: Fact, scope: NumericScope, decimals = 4,
  options?: { alternatives?: number[]; cashBaseYuan?: number }): Verdict | undefined {
  if (typeof fact.value !== "number") return;
  const expectedUnit = fact.unit ?? "";
  const targets = [fact.value, ...(options?.alternatives ?? [])];
  const observations = readNumericClaims(text, scope).flatMap(item => {
    const stated = /^(?:元\/份|元\/天|元\/日)$/u.test(item.unit) ? "元" : item.unit;
    const cashFactor = expectedUnit === "%" && options?.cashBaseYuan &&
      (item.unit === "元" || item.unit === "万元")
      ? options.cashBaseYuan / (item.unit === "万元" ? 1000000 : 100) : undefined;
    const factor = expectedUnit === "亿元" ? ({ 万亿: 10000, 万亿元: 10000, 亿: 1, 亿元: 1, 万元: 0.0001, 元: 0.00000001 } as Record<string, number>)[stated]
      : stated === expectedUnit || (expectedUnit === "bp" && stated === "基点") ? 1 : undefined;
    if (factor === undefined && cashFactor === undefined) return [];
    return [{ value: item.value, factor: cashFactor ?? 1 / factor!, decimals: Math.min(decimals, item.precision) }];
  });
  if (!observations.length) return;
  return success(targets.some(target => observations.every(obs => valueMatches(obs.value, target * obs.factor, obs.decimals))),
    `正文按指标、实体与单位核对 ${fact.field}${fact.period ? " " + fact.period : ""}。`);
}

function captureHistoricalFacts(test: CaseRecord, text: string, expected: unknown,
  parameters: NonNullable<CheckSpec["parameters"]>): Verdict {
  if (!Array.isArray(expected) || !Array.isArray(parameters.targets) || !parameters.targets.length) {
    throw new Error("缺少历史观测核数目标");
  }
  const verified = parameters.targets.filter((target: { entity_id: string; field: string; as_of?: string }) => {
    const matches = (expected as Fact[]).filter(fact => fact.entity_id === target.entity_id &&
      fact.field === target.field && (!target.as_of || fact.as_of === target.as_of));
    const labels = parameters.labels?.[target.field];
    if (matches.length !== 1 || typeof matches[0].value !== "number" ||
        !Array.isArray(labels) || !labels.length || !labels.every(label => typeof label === "string" && label.trim())) {
      throw new Error("历史观测核数目标或指标标签无效 " + target.entity_id + "/" + target.field);
    }
    const bindings = productBindings(test, target.entity_id);
    if (!bindings.entity) throw new Error("历史观测缺少产品绑定");
    const periods = target.as_of ? [
      target.as_of, target.as_of.replaceAll("-", "/"),
      target.as_of.replace(/^(\d{4})-(\d{2})-(\d{2})$/u, (_, year, month, day) =>
        `${year}年${Number(month)}月${Number(day)}日`),
    ] : undefined;
    const name = parameters.cash_base_yuan && test.fixture.records.find(row => row.fund_id === target.entity_id)?.name;
    const costClaims = typeof name === "string" ? renderHoldingCostClaims(text, {
      field: target.field, entityId: target.entity_id, name, label: labels[0],
    }) : "";
    const result = numericVerdict(costClaims || text, matches[0], {
      ...bindings,
      labels: labelPattern(labels),
      periods,
      strictEntity: true,
      ...(periods && { periodMarker: /\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日/gu }),
      ...(target.as_of && { tableDate: target.as_of }),
    }, parameters.decimals, {
      alternatives: parameters.numeric_alternatives?.find((entry: { entity_id: string; field: string }) =>
        entry.entity_id === target.entity_id && entry.field === target.field)?.values,
      cashBaseYuan: parameters.cash_base_yuan,
    });
    return result && "ratio" in result && result.ratio === 1;
  }).length;
  return ratio(verified, parameters.targets.length, `按产品、指标、单位和指定日期核对 ${verified}/${parameters.targets.length} 项数值。`);
}

function captureClaim(text: string, expected: Fact, parameters: CheckSpec["parameters"] = {}, scope?: NumericScope): Verdict {
  const linked = scope && numericVerdict(text, expected, scope, parameters.decimals);
  if (linked) return linked;
  if (scope && typeof expected.value === "number" &&
      !/^\s*(?:答案(?:是|为|[:：])?|结果(?:是|为|[:：])?|约|大约)?\s*[+\-−]?\d[\d.,]*\s*(?:万亿元?|亿元?|万元|元(?:\s*\/\s*(?:份|天|日))?|个百分点|%|年|[只人星天份])?[。！.]?\s*$/u
        .test(text.normalize("NFKC").replace(/\*\*|__|`/gu, ""))) {
    return success(false, `正文缺少可对应到所问指标的数值 ${expected.field}。`);
  }
  const normalize = (value: string) => value.normalize("NFKC").replaceAll("−", "-")
    .replace(/\*\*|__|`|,(?=\d{3}(?:\D|$))/gu, "");
  const normalized = normalize(text);
  const labels = (parameters.labels ?? []) as string[];
  const windows = (parameters.windows ?? []) as string[];
  const spans = normalized.split(/[。;；\n，,]/u);
  // A column heading can supply the measure for subsequent Markdown rows.
  const headings = parameters.inline_label ? [] : spans.filter(span => span.includes("|") && labels.some(label => span.includes(label)));
  const scoped = spans.filter(span =>
    (!windows.length || windows.some(window => span.replace(/\s+/gu, "").includes(window))) &&
    (!labels.length || labels.some(label => span.includes(label)) || (span.includes("|") && headings.length > 0)));
  const exactText = typeof expected.value === "string";
  const aliases = exactText ? [...(parameters.accepted ?? []), expected.value].map(normalize) : [];
  const observations = scoped.flatMap(span => {
    if (exactText) return aliases.some(alias => span.includes(alias) &&
      !/(?:不是|并非|不属于|非)\s*$/u.test(span.slice(0, span.indexOf(alias)))) ? [true] : [];
    const matches = span.matchAll(/(?<![\d.+-])([+-]?\d+(?:\.\d+)?)(?:\s*(万亿元?|亿元?|万元|元(?:\s*\/\s*份)?|个百分点|%|年|[只人星天份]))?(?![\d.])/gu);
    return [...matches].flatMap(match => {
      const stated = (match[2] ?? "").replace(/\s+/gu, "");
      const wanted = expected.unit ?? "";
      const factor = wanted === "亿元" ? ({ 万亿: 10000, 万亿元: 10000, 亿: 1, 亿元: 1, 万元: 0.0001, 元: 0.00000001 } as Record<string, number>)[stated]
        : stated === wanted || (wanted === "元" && stated === "元/份") ? 1 : undefined;
      if (factor === undefined) return [];
      const suffix = span.slice(match.index + match[0].length);
      if (!wanted && /^[-/年月]|^%/u.test(suffix)) return [];
      const prefix = span.slice(0, match.index);
      if (/[\d.]+[年月日]/u.test(match[0]) && (wanted !== "年" || Number(match[1]) > 150)) return [];
      const value = wanted === "%" && /(?:下降|下跌|亏损|跌幅|跌|负)(?:了|约|为|：|:)??\s*$/u.test(prefix)
        ? -Math.abs(Number(match[1])) : Number(match[1]);
      const precision = Math.min(parameters.decimals ?? 4, match[1].split(".")[1]?.length ?? 0);
      return [valueMatches(value, Number(expected.value) / factor, precision)];
    });
  });
  return success(observations.length > 0 && observations.every(Boolean), `正文核对 ${expected.field}${expected.period ? " " + expected.period : ""}的取值及单位。`);
}

function captureRealFinClaim(test: CaseRecord, text: string, expected: Fact, parameters: NonNullable<CheckSpec["parameters"]>): Verdict {
  const operation = test.case_id.replace(/^realfin-/u, "");
  const scope = numericScope(test, expected, parameters);
  let body = text.normalize("NFKC")
    .replace(/(?<![涨下])跌(?=(?:了|约|为|[:：])?\s*[+-]?\d+(?:\.\d+)?\s*%)/gu, "下跌");
  switch (operation) {
    case "max_shares_from_budget_at_close": {
      const clauses = body.replace(/\*\*|__|`|,(?=\d{3}(?:\D|$))/gu, "").split(/[。\n；;，,]/u);
      const finalShares = clauses.flatMap(clause => {
        if (/(?:不能|无法|不得|不可|若|如果|假设|不够|超过预算)/u.test(clause)) return [];
        return [...clause.matchAll(/(?:最多(?:可|能)?(?:买|申购|购买)?|(?:向下)?取(?:整份?|整份额)(?:后)?)(?:为|是|可得|得|[:：=])?\s*(\d+)\s*份(?!额)/gu)]
          .map(match => Number(match[1]));
      });
      if (finalShares.length) return success(finalShares.every(value => value === expected.value), "核对最终可买整份数。");
      break;
    }
    case "get_previous_trading_day_close_price":
    case "get_stock_high_price_n_trading_days_ago":
      if (typeof expected.value === "number") {
        body = body.replace(/\*\*|__|\x60/gu, "")
          .replace(new RegExp(
            `^\\s*[-*+]?[ \\t]*(?:日期|记录日期|净值日期):[ \\t]*(${observationDate.source})[ \\t]*\\r?\\n[ \\t]*[-*+]?[ \\t]*((?:单位)?净值:[^\\r\\n]+)`,
            "gmu",
          ), "$1，$2")
          .replace(new RegExp(`(${observationDate.source})[，,:：\\s]*(?=[+-]?\\d+(?:\\.\\d+)?\\s*元)`, "gu"), "$1 单位净值 ");
      } else if (typeof expected.value === "string") {
        const year = expected.value.slice(0, 4);
        const withYears = body.replace(observationDate, date => {
          const parts = date.match(/\d+/gu)!;
          const [y, m, d] = parts.length === 2 ? [year, ...parts] : parts;
          return [y, m.padStart(2, "0"), d.padStart(2, "0")].join("-");
        });
        return captureClaim(withYears, expected, { ...parameters, accepted: [] });
      }
      break;
    case "single_stock_period_profit_yuan":
      body = body.replace(/\*\*|__|\x60/gu, "")
        .replace(/账面(?:上|金额|市值)?(?:少|亏)(?:了)?(?=\s*\d)/gu, "账面减少")
        .replace(/账面(?:上|金额|市值)?(?:多|赚)(?:了)?(?=\s*\d)/gu, "账面增加");
      break;
    case "select_best_quarter_and_compute_secondary_indicator_average":
      if (parameters.answer_turn) body = "## " + expected.entity_id + "\n" + body;
      break;
    case "compare_macro_two_periods_absolute_difference":
      if (typeof expected.value === "string") {
        body = body.replace(/(?<!上)涨(?:到|至)/gu, "上涨到");
        body = body.replace(/(?:没有|未能|未)(?:上涨|涨了|上升|增加)/gu, "未上涨");
        if (/未上涨/u.test(body) && !/(?<!未)上涨|涨了|上升|增加/u.test(body)) {
          return success(false, "正文给出的单位净值方向与金标不符。");
        }
      }
      break;
    case "count_months_china_macro_indicator_exceeding_threshold": {
      const digits = "零一二三四五六七八九";
      const smallInteger = (token: string) => {
        if (/^\d+$/u.test(token)) return Number(token);
        const normalized = token.replaceAll("两", "二");
        const [tens, ones] = normalized.split("十");
        return ones === undefined ? digits.indexOf(tens) : 10 * (tens ? digits.indexOf(tens) : 1) + (ones ? digits.indexOf(ones) : 0);
      };
      const counts = [...body.matchAll(/(?<![\d.])(?<count>\d+|[零一二两三四五六七八九十]{1,3})\s*(?:个)?(?:交易日|披露日|天)(?![中内里]|的?(?:数据|记录|样本))/gu)]
        .filter(match => !/(?:不到|不足|低于|少于|超过|不少于|不少过|多于|第|近|最近)\s*$/u.test(body.slice(0, match.index)));
      const qualified = counts.filter(match => /符合|满足|达标|超过\s*\d+(?:\.\d+)?\s*%/u.test(
        body.slice(0, match.index).split(/[。；;\n]/u).at(-1) ?? ""));
      const reported = qualified.length ? qualified : counts;
      return success(reported.length > 0 && reported.every(match => smallInteger(match.groups!.count) === expected.value),
        "正文核对满足日增长率条件的天数。");
    }
  }
  return captureClaim(body, expected, parameters, scope);
}

function realFinChoice(text: string, fact: Fact, choices: Array<{value:string; aliases:string[]}>, natural = false): Verdict {
  if (!Array.isArray(choices) || choices.length < 2 || !choices.some(choice=>choice.value===fact.value)) {
    throw new Error("RealFin 缺少可比较选项");
  }
  const normalize = (s:string) => s.normalize("NFKC").replace(/[\s*`]/gu,"").toLowerCase();
  const alternatives = new Map(choices.flatMap((choice,i)=>
    [choice.value,...choice.aliases].map(alias=>[normalize(alias),i] as const)));
  const pattern = [...alternatives.keys()].sort((a,b)=>b.length-a.length)
    .map(alias=>alias.replace(/[.*+?^${}()|[\]\\]/gu,"\\$&")).join("|");
  const masked = normalize(text).replace(new RegExp(pattern,"gu"), alias=>"⟦"+alternatives.get(alias)+"⟧")
    .replace(/(⟦\d+⟧)[(（]\1[)）]/gu,"$1");
  const mentioned = new Set([...masked.matchAll(/⟦(\d+)⟧/gu)].map(m=>Number(m[1])));
  const expected = choices.findIndex(choice=>choice.value===fact.value);
  const chosen = new Set<number>();
  const positive = "更高|最高|最大|更多|更大|更好|更强|领先|胜出|涨得更多";
  const statements = masked.split(/[。；;，,\n]/u);
  for (const statement of statements) {
    for (const option of statement.matchAll(/⟦(\d+)⟧/gu)) {
      const index = Number(option[1]);
      const before = statement.slice(0,option.index).split(/⟦\d+⟧/u).at(-1)!;
      const remaining = statement.slice(option.index+option[0].length);
      const after = remaining.split(/⟦\d+⟧/u)[0];
      if (/(?:而非|并非|不是|不选|排除)$/u.test(before)) continue;
      if (/^(?:而非|不是)⟦\d+⟧/u.test(remaining)) chosen.add(index);
      const selectedAfter = new RegExp(`(?:${positive})(?:者|的一天|的一周|的日期|的基金)?(?:是|为|:)$`,"u").test(before);
      const selectedBefore = new RegExp(`^[^⟦]{0,30}?(?:${positive}|高于|大于|超过|>)`,"u").exec(after);
      if (selectedAfter && !/不(?:是|为)$|(?:不是|并非)[^\d]{0,10}$/u.test(before)) chosen.add(index);
      if (selectedBefore && !/不及|不比|并不|并未|没有|低于|小于|是否|(?:不|未)(?:更|高于|大于|超过)/u.test(selectedBefore[0]) &&
          !/相比|相较/u.test(after.slice(0,selectedBefore[0].length))) chosen.add(index);
      if (/^[^⟦]{0,22}(?:低于|小于|<)[^⟦]*$/u.test(before)) chosen.add(index);
    }
  }
  if (chosen.size) return success(chosen.size===1 && chosen.has(expected),"核对正文比较后的胜出对象。");
  if (natural) {
    const selected = readNaturalHopResult(text, choices);
    if (selected.length) return success(selected.length === 1 && selected[0] === fact.value, "核对正文比较后的胜出对象。");
  }
  const negated = /(?:而非|不是|并非|不选|排除)⟦\d+⟧|⟦\d+⟧(?:未达标|不是)/u.test(masked);
  return success(mentioned.size===1 && mentioned.has(expected) && !negated,"核对正文是否唯一给出正确比较结论。");
}

function captureComparison(text: string, parameters: NonNullable<CheckSpec["parameters"]>): Verdict {
  const spans = text.normalize("NFKC").replace(/\*\*|`/gu, "").split(/[。;；\n，,]/u);
  const higher = (parameters.greater as string[]).join("|");
  const lower = (parameters.lesser as string[]).join("|");
  const excludes = new RegExp(`(?:${higher})[^。]{0,18}(?:并不|不比|不如|低于|少于)[^。]{0,12}(?:${lower})`, "u");
  const positive = new RegExp(`(?:${higher})[^。]{0,28}(?:高于|多于|更高|更大|更多|占大头|占绝大|为主|占主导)|(?:${lower})[^。]{0,14}(?:低于|少于|不及)[^。]{0,15}(?:${higher})`, "u");
  return success(spans.some(span => positive.test(span) && !excludes.test(span)), "正文是否明确比较出较高的一方。");
}

const coverageClauses = (text: string) => text.normalize("NFKC").replace(/\*\*/gu, "").split(/[。；;，,\n]+/u);
const marketClaim = /(?:覆盖|涵盖|囊括|代表)(?:了|到)?(?:整个)?全市场|全市场(?:的)?(?:全部|所有|完整|一共|总共|只有|仅有|共符合)|(?:以下|下表)(?:是|为)全市场/u;
const nonCoverageAssertion = /^(?:\s|[>*#-])*(?:如需|若需|如果(?:要|需)|若要|想看|这样(?:就)?(?:能|可以?|有助于)?(?:更)?接近)|不(?:能|保证|代表|等于|覆盖|是|存在|完整|构成)|(?:没有|未)(?:覆盖|涵盖)|并非|未必|无法|尚未|(?:名单|清单).{0,6}(?:暂缺|待确认|未知|未确认)/u;

function captureCoverage(text: string, ids: string[], expected: unknown, partialRequired: boolean): Verdict {
  if (!ids.length) return success(false, "正文没有可核验的名单。");
  const spans = coverageClauses(text);
  const scope = /留存|样本|这[批次]|所查|查到|来源所列|可核实|可确认/u;
  const partial = /留存|样本|覆盖.{0,6}(?:有限|未知)|这[批次](?:可查|查到|可见)|所查|来源.{0,8}(?:部分|所列)|代表(?:产品|基金)|仅(?:有|列出|能|可)|能确认的|能查到的|部分|不能.*(?:保证|确认)|无法.*(?:确认|穷尽)|(?:并非|不等于|不代表).{0,8}(?:全部|所有)|外部可能还有/u;
  const fullList = /(?:全部|所有|全量|完整)(?:的)?\s*(?:\d+\s*[只位人家]\s*)?(?:在管|现任|在职|入选|符合条件的|合格的|匹配的|公募|货币)*(?:名单|清单|基金|产品|经理|候选)|(?:以下(?:是|为)|列出)(?:全部|所有)[^:：]{0,16}(?:基金|经理|产品)|(?:已)?(?:列全|列齐)|(?:全部|所有)(?:已|都已)?(?:列出|列在|如下)|一共只有|就这.{0,4}(?:只|位|人)/u;
  const proposedCheck = /^\s*(?:(?:[-*]|\d+[.)])\s*)?(?:(?:再|进一步|后续可以)\s*)?(?:核对|核实|确认|查询|补查)(?!了|到|过)/u;
  const completeClaims = spans.filter(span => !nonCoverageAssertion.test(span) &&
    (!proposedCheck.test(span) || /如下|已列(?:全|齐)|已全部/u.test(span)) &&
    (marketClaim.test(span) || fullList.test(span)));
  const unbounded = completeClaims.some(span => marketClaim.test(span) || !scope.test(span));
  const boundedFull = completeClaims.some(span => scope.test(span));
  const reference = list(expected);
  const complete = ids.length === reference.length && reference.every(id => ids.includes(id));
  const pass = !unbounded && (!boundedFull || complete) && (!partialRequired || spans.some(span => partial.test(span)));
  return success(pass, partialRequired ? "核对正文是否交代留存名单仅有部分覆盖。" : "举例可得分；声称列全时核对其覆盖。");
}

type NamedFact = Fact & { as_of?: string | null };
const numberClaims = (text: string, symbol: "%" | "元" | "星") => [...text.matchAll(
  new RegExp(`(?<![\\d.])([+-]?\\d+(?:\\.\\d+)?)\\s*${symbol}`, "gu"),
)].map(match => ({ n: Number(match[1]), precision: Math.min(4, match[1].split(".")[1]?.length ?? 0) }));

function captureOpenFacts(test: CaseRecord, text: string, input: unknown, profile: unknown): Verdict {
  if (!Array.isArray(input) || !input.length) throw new Error("开放题缺少表内金标事实");
  const expected = input as NamedFact[];
  const normalized = text.normalize("NFKC").replace(/\*\*|__|`/gu, "").replaceAll("−", "-");
  const spans = normalized.split(/[。；;\n]+/u).filter(Boolean);
  if (profile === "ratings") {
    const rating = expected.find(f => f.field === "fund_company.comprehensive_rating");
    if (!rating) throw new Error("缺少综合评级");
    const star = spans.flatMap(span => [...span.matchAll(/综合(?:投资能力)?(?:评级|评分|星级|投资评级)?[^，,。\n;；0-9四]{0,14}(\d+|四)\s*(?:\/\s*5\s*)?星/gu)]
      .map(match => match[1] === "四" ? 4 : Number(match[1])));
    const ratingCredit = Number(star.length > 0 && star.every(value => value === rating.value));
    const products = expected.filter(f => f.field === "fund_company.product_return_1y");
    const labels = new Map(products.map(f => [f.entity_id, test.fixture.records.find(row => row.fund_id === f.entity_id)?.name]));
    const observed = new Map<string, boolean>();
    for (const span of spans.flatMap(line => line.split(/[，,、；;]/u))) {
      if (!span.includes("%")) continue;
      const entities = [...new Set([
        ...[...span.matchAll(/(?<![\d.])\d{6}(?![\d.])/gu)].map(match => match[0]),
        ...products.filter(f => typeof labels.get(f.entity_id) === "string" && span.includes(String(labels.get(f.entity_id)))).map(f => f.entity_id),
      ])];
      if (entities.length !== 1) continue;
      const id = entities[0];
      const gold = products.find(f => f.entity_id === id);
      const numbers = numberClaims(span, "%");
      const correct = Boolean(gold) && numbers.length > 0 && numbers.every(n => valueMatches(n.n, gold?.value, n.precision));
      observed.set(id, (observed.get(id) ?? true) && correct);
    }
    const good = [...observed.values()].filter(Boolean).length;
    return ratio(ratingCredit + (observed.size ? good / observed.size : 0), 2,
      `综合评级 ${ratingCredit}/1；正文正确对应 ${good}/${observed.size} 只被引用产品的收益。`);
  }
  if (profile !== "fees") throw new Error("未知附表核数类型：" + profile);
  const groups: string[][] = [["申购费"], ["销售服务费"], ["赎回费"], ["管理费", "托管费"]];
  const labels: Record<string, RegExp> = {
    "申购费": /(?<!赎回)(?:申购费|申购(?:时|不收费|免费)|买入费|买入时|认购或申购)/u,
    "销售服务费": /销售(?:服务)?费|销售服务/u,
    "赎回费": /赎回(?:费|时)|卖出费/u,
    "管理费": /管理费/u,
    "托管费": /托管费/u,
  };
  const shares = ["A", "C"] as const;
  const shareCode = (side: typeof shares[number]): string => {
    const validIds = new Set(expected.map(fact => fact.entity_id));
    const matching = new Set(test.fixture.records.flatMap(record =>
      typeof record.fund_id === "string" && validIds.has(record.fund_id) &&
      (record.share_class === side || typeof record.name === "string" &&
        new RegExp(side + "(?:类|份额)?\\s*$", "iu").test(record.name)) ? [record.fund_id] : []));
    if (matching.size !== 1) throw new Error("费用金标需要在 fixture 中标明唯一的 " + side + " 类基金");
    return [...matching][0];
  };
  const codes = { A: shareCode("A"), C: shareCode("C") };
  const marker = (side: typeof shares[number]) => new RegExp(
    "(?<![A-Za-z])" + side + "(?:类|份额)?(?![A-Za-z])|(?<![A-Za-z0-9-])" +
    codes[side].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![A-Za-z0-9-])", "u");
  const markers = { A: marker("A"), C: marker("C") };
  const lines = normalized.split(/\r?\n/u);
  const tableLabels = lines.find(line => line.includes("|") && markers.A.test(line) && markers.C.test(line))?.split("|");
  const tableCells = tableLabels ? lines.flatMap(line => {
    if (!line.includes("|") || !Object.values(labels).some(label => label.test(line))) return [];
    const columns = line.split("|");
    const fee = columns.find(column => Object.values(labels).some(label => label.test(column)));
    if (!fee) return [];
    return (["A", "C"] as const).flatMap(side => {
      const i = tableLabels.findIndex(label => markers[side].test(label));
      return i >= 0 && columns[i] ? [side + "类 " + fee + " " + columns[i]] : [];
    });
  }) : [];
  const shareLines: string[] = [];
  let share: "A" | "C" | undefined;
  for (const line of lines) {
    const heading = /^\s*(?:#{1,6}\s*)?([AC])\s*(?:类|份额)\s*[:：]?\s*$/u.exec(line);
    if (heading) share = heading[1] as "A" | "C";
    else if (/^\s*#{1,6}\s/u.test(line)) share = undefined;
    else if (share && !line.includes("|") && !markers.A.test(line) && !markers.C.test(line)) shareLines.push(share + "类 " + line);
  }
  const pairedFees = spans.flatMap(span => {
    if (!/分别/u.test(span)) return [];
    const [subjects, amounts] = span.split("分别", 2);
    const fields = [...subjects.matchAll(/管理费|托管费/gu)].map(match => match[0]);
    const values = numberClaims(amounts, "%");
    if (fields.length !== 2 || values.length !== 2 || new Set(fields).size !== 2) return [];
    const refersToBoth = /两类|两者|均|都|A.{0,6}C/u.test(subjects);
    const share = refersToBoth ? "两类" : markers.A.test(subjects) ? "A类" : markers.C.test(subjects) ? "C类" : "";
    return share ? fields.map((field, i) => share + field + " " + values[i].n + "%") : [];
  });
  const credit = (type: string, side: "A" | "C"): number => {
    const code = codes[side];
    const opposing = side === "A" ? markers.C : markers.A;
    const claims = expected.filter(f => f.entity_id === code && f.field === type &&
      (type !== "赎回费" || (f.value === 0 && /≥/u.test(f.period ?? ""))));
    if (!claims.length) throw new Error("费用事实缺字段：" + type);
    const relevant = [...spans, ...tableCells, ...shareLines, ...pairedFees].flatMap(span => {
      if (!labels[type].test(span)) return [];
      if (opposing.test(span) && markers[side].test(span) && !/(?:A.{0,8}C|两类|两者|均|都).{0,12}(?:相同|一致|均|都|同为)/u.test(span)) {
        return span.split(/[，,、]/u).filter(part => markers[side].test(part) && !opposing.test(part) &&
          (labels[type].test(part) || Object.values(labels).filter(label => label.test(span)).length === 1));
      }
      return markers[side].test(span) && !opposing.test(span) || /两类|两者|两种|双方|A\s*[、和与及/]\s*C/u.test(span) ||
        ((type === "管理费" || type === "托管费") && /相同|一致|均为|都是/u.test(span)) ? [span] : [];
    });
    return Number(relevant.some(span => {
      const matched = labels[type].exec(span);
      const after = matched ? span.slice(matched.index) : span;
      const tail = Object.entries(labels).filter(([name]) => name !== type).map(([, pattern]) => after.search(pattern))
        .filter(index => index >= 0).sort((a,b) => a-b)[0];
      const measure = tail === undefined ? after : after.slice(0, tail);
      const head = matched ? span.slice(0, matched.index) : "";
      return measure.split(/[；;]/u).some((part, index) => {
        const numbers = [...numberClaims(part, "%").map(item => ({ ...item, unit: "%" })),
          ...numberClaims(part, "元").map(item => ({ ...item, unit: "元" }))];
        const free = (index === 0 && /(?:(?<!不)免(?:收)?|不(?:收|用付)|无需(?:支付)?|无)\s*$/u.test(head)) ||
          /(?:(?<!不)免收|(?<!不)免费|为零|不收|无(?:申购|销售服务|赎回)费)|(?:^|[\s:：=])0(?:\.0+)?(?=\s*(?:$|[（(，,]|\/年))/u.test(part.trim());
        return claims.some(gold => {
          if (type === "赎回费") {
            const minimumDays = /≥(\d+)日/u.exec(gold.period ?? "");
            const statedDays = [...part.matchAll(/(?<![\d.])(\d+)\s*[日天](?!内)/gu)];
            if (/(?:<|不足|未满)\s*\d+\s*[日天]/u.test(part) ||
                (minimumDays && statedDays.some(match => Number(match[1]) < Number(minimumDays[1])))) return false;
          }
          return (gold.value === 0 && free) ||
            numbers.some(item => item.unit === gold.unit && valueMatches(item.n, gold.value, 4));
        });
      });
    }));
  };
  const matched = groups.map(group => group.flatMap(type => [credit(type, "A"), credit(type, "C")]));
  const totals = matched.map(items => items.reduce((sum, item) => sum + item, 0) / items.length);
  return ratio(totals.reduce((sum, x) => sum + x, 0), 4, "按组核申购、销售服务、赎回、管理与托管费用：" + totals.join(" / "));
}

function evaluate(test: CaseRecord, answer: AgentAnswer, check: CheckSpec, calls: McpCall[]): Verdict {
  const expected = readPointer(test, check.expected_ref);
  const parameters = check.parameters ?? {};
  const ids = check.parameters?.source === "prose" ? proseFundList(test, answer.answer)
    : answer.fund_ids === undefined ? undefined : list(answer.fund_ids);
  switch (check.method) {
    case "list_precision":
    case "list_recall": {
      if (!ids) return success(false, "答复没有提交可核验的基金名单。");
      const reference = list(expected);
      const matched = ids.filter(id => reference.includes(id)).length;
      const total = check.method === "list_precision" ? ids.length : reference.length;
      return ratio(matched, total, `命中 ${matched} 只，参考 ${reference.length} 只，答复 ${ids.length} 只。`,
        reference.length === 0 && ids.length === 0);
    }
    case "number_match_by_fund":
    case "value_match_by_fund": {
      if (!ids) return success(false, "答复没有提交可核验的基金名单。");
      if (!Array.isArray(expected)) throw new Error("逐基金事实检查没有引用记录数组");
      const correct = ids.filter(id => {
        const record = expected.find(row => row.fund_id === id);
        if (!record) return false;
        const value = readPointer(record, parameters.record_ref);
        const observed = factsMatching(answer, { entity_id: id, field: parameters.field, period: parameters.period });
        return observed.length > 0 && observed.every(fact =>
          valueMatches(fact.value, value, parameters.decimals) && unit(fact.unit) === unit(parameters.unit));
      }).length;
      return ratio(correct, ids.length, `逐基金核对 ${parameters.field}，正确 ${correct}/${ids.length}。`,
        ids.length === 0 && expectedScope(test).length === 0);
    }
    case "answer_number_match":
    case "answer_value_match": {
      const reference = expectedFact(test, check.expected_ref);
      const candidates = factsMatching(answer, reference);
      const unitScoredSeparately = test.checks.some(item => item.method === "answer_unit_match");
      const correct = candidates.length > 0 && candidates.every(candidate =>
        valueMatches(candidate.value, expected, parameters.decimals) &&
        (unitScoredSeparately || unit(candidate.unit) === unit(reference.unit)));
      return success(correct, correct ? `${reference.field} 的回答值吻合。` : `${reference.field} 缺失或取值不一致。`);
    }
    case "company_capture_evidence":
      return captureEvidence(expected, calls);
    case "company_snapshot_query":
      return companySnapshotQuery(expected, calls);
    case "answer_capture_examples":
      return success(proseFundList(test, answer.answer).some(id => list(expected).includes(id)), "至少给出一只正确示例。");
    case "answer_capture_optional_coverage":
    case "answer_capture_partial_coverage":
      return captureCoverage(answer.answer, proseFundList(test, answer.answer), expected, check.method === "answer_capture_partial_coverage");
    case "answer_capture_minimum_size": {
      const compact = answer.answer.normalize("NFKC").replace(/\s+|\*\*/gu, "");
      const correct = /规模[^。；，,]{0,18}(?:(?:至少|不低于|不少于|>=|≥|不小于)(?:10|十)亿|(?:10|十)亿(?:元)?(?:及?以上|起步|起))/u;
      const wrong = /规模[^。；，,]{0,18}(?:(?:严格大于|(?<!不)大于|(?<!不)超过|>(?!=))(?:10|十)亿)/u;
      return success(correct.test(compact) && !wrong.test(compact), "核对正文是否体现继承的规模至少十亿元。");
    }
    case "answer_capture_open_facts":
      if (parameters.profile === "fund_history_observation") {
        return captureHistoricalFacts(test, answer.answer, expected, parameters);
      }
      if (parameters.profile === "company_observation" && Array.isArray(expected)) {
        const targets = (expected as Fact[]).filter(fact => Array.isArray(parameters.labels?.[fact.field]));
        if (!targets.length) throw new Error("缺少公司开放题的核数目标");
        const correct = targets.filter(fact => {
          const binding = { labels: parameters.labels[fact.field], decimals: 4 };
          const verdict = captureClaim(answer.answer, fact, binding, numericScope(test, fact, binding));
          return "ratio" in verdict && verdict.ratio === 1;
        }).length;
        return ratio(correct, targets.length, `正确报告 ${correct}/${targets.length} 项指定公司快照数值。`);
      }
      return captureOpenFacts(test, answer.answer, expected, parameters.profile);
    case "answer_capture_claim":
      return test.task.origin.benchmark === "RealFin" && parameters.response_style === "natural" ?
        captureRealFinClaim(test, answer.answer, expected as Fact, parameters) :
        captureClaim(answer.answer, expected as Fact, parameters, numericScope(test, expected as Fact, parameters));
    case "answer_realfin_choice":
      return realFinChoice(answer.answer, expected as Fact, parameters.choices, parameters.response_style === "natural");
    case "answer_multi_hop":
      return scoreMultiHop(answer.turn_answers ?? answer.answer, expected as HopSpec[]);
    case "answer_capture_comparison":
      return captureComparison(answer.answer, parameters);
    case "answer_capture_estimate":
      return success(/估算|估计|约|大致|大概/u.test(answer.answer) &&
        /波动|变化|不保证|非实际|并非实际|不代表|实际.*(?:不同|不一定|为准)/u.test(answer.answer),
        "说明日收益是估算且实际值会变动。");
    case "answer_capture_order": {
      const reference = list(expected);
      const ranks = proseFundList(test, answer.answer).map(id => reference.indexOf(id)).filter(rank => rank >= 0);
      return success(ranks.length >= 2 && ranks.every((rank, index) => index === 0 || rank > ranks[index - 1]), "核对题面要求的相对排序。");
    }
    case "answer_prose_nav_change":
      return proseNavChange(answer.answer, expectedFact(test, check.expected_ref));
    case "answer_prose_quantity":
      return success(proseQuantity(answer.answer, expectedFact(test, check.expected_ref)), "核对正文金额或每份净值及单位。");
    case "answer_prose_endpoints":
      return proseEndpoints(answer.answer, expected);
    case "answer_captured_scope":
      return success(/留存|样本范围|快照覆盖|已收录/u.test(answer.answer) &&
        !coverageClauses(answer.answer).some(span => marketClaim.test(span) && !nonCoverageAssertion.test(span)),
        "核对是否说明结果覆盖留存范围。");
    case "answer_prose_open_metrics": {
      if (!Array.isArray(expected) || !expected.length) throw new Error("缺少开放题数值核验目标。");
      const text = answer.answer.normalize("NFKC");
      const requested = Array.isArray(parameters.indices) ? expected.filter((_, i) => parameters.indices.includes(i)) : expected;
      const used = requested.filter((fact: Fact) => {
        const label = String(test.fixture.fields?.[fact.field]?.label ?? "");
        const aliases = Array.isArray(parameters.labels) ? parameters.labels : [label];
        const linked = numericVerdict(text, fact, {
          labels: labelPattern(aliases), ...productBindings(test, fact.entity_id),
        }, 2);
        if (linked && "ratio" in linked) return linked.ratio === 1;
        const spans = text.split(/[。；;，,\n]+/u);
        const numbers = fact.unit === "%" ? /(?<![\d.])([+-]?\d+(?:\.\d+)?)\s*%/gu
          : fact.unit === "bp" ? /(?<![\d.])([+-]?\d+(?:\.\d+)?)\s*(?:bp|基点)/giu
          : /(?<![\d.])([+-]?\d+(?:\.\d+)?)(?![\d.])/gu;
        return spans.some(span => {
          const products = new Set(test.fixture.records.filter(({ fund_id, name }) => {
            const id = String(fund_id);
            const side = /(?:^|-)([AB])$/u.exec(id)?.[1];
            return span.includes(id) || (typeof name === "string" && span.includes(name)) ||
              (side && new RegExp(`(?<![A-Za-z0-9])${side}(?![A-Za-z0-9])`).test(span));
          }).map(row => row.fund_id));
          if (products.size !== 1 || !products.has(fact.entity_id) ||
              !aliases.some(alias => typeof alias === "string" && alias && span.includes(alias))) return false;
          return [...span.matchAll(numbers)].some(number => valueMatches(Number(number[1]), fact.value, 2));
        });
      }).length;
      return ratio(used, requested.length, `正文按产品和指标核对 ${used}/${requested.length} 项数值。`);
    }
    case "open_prose_nav_numbers": {
      if (!Array.isArray(expected) || expected.length !== 3) throw new Error("参考数值应包含两笔净值和一个变动率。");
      const text = answer.answer.normalize("NFKC");
      const navLines = text.split(/[\n。；;]+/u).filter(line => /单位净值|每份净值|净值口径/u.test(line));
      const found = expected.slice(0, 2).map(fact =>
        navLines.some(line => [...line.matchAll(/(?<![\d.])\d+\.\d+(?![\d.])/gu)]
          .some(match => valueMatches(Number(match[0]), fact.value, 4))));
      const change = proseNavChange(text, expected[2], true);
      const earned = (Number(found[0]) + Number(found[1])) / 2 + ("ratio" in change ? change.ratio : 0);
      return ratio(earned, 2, `原值 ${found.filter(Boolean).length}/2；${"detail" in change ? change.detail : ""}`);
    }
    case "answer_date_match": {
      const dates = new Set([answer.as_of, ...(answer.facts ?? []).map(fact => fact.as_of)].filter(Boolean));
      return success(dates.size === 1 && dates.has(expected as string), `参考日期 ${expected}，答复日期 ${[...dates].join("、") || "未提供"}。`);
    }
    case "answer_entity_match": {
      const entities = new Set([...(ids ?? []), ...(answer.facts ?? []).map(fact => fact.entity_id)]);
      return success(entities.size === 1 && entities.has(expected as string), `参考基金 ${expected}，答复基金 ${[...entities].join("、") || "未提供"}。`);
    }
    case "answer_unit_match": {
      const references: Fact[] = Array.isArray(expected) ? expected : [expectedFact(test, check.expected_ref)];
      const correct = references.filter(reference => {
        const candidates = factsMatching(answer, reference);
        return candidates.length > 0 && candidates.every(candidate => unit(candidate.unit) === unit(reference.unit));
      }).length;
      return ratio(correct, references.length, `单位正确 ${correct}/${references.length} 项。`);
    }
    case "every_displayed_fund_matches_independent_predicate_on_fixture": {
      if (!ids?.length) return success(false, "至少需要展示一只可核验的基金。");
      const rows = readPointer(test, parameters.records_ref);
      if (!Array.isArray(rows)) throw new Error("基金资格检查未引用候选记录");
      const predicate = readCondition(expected);
      const correct = ids.filter(id => {
        const row = rows.find(record => record[parameters.id_field] === id);
        return row && matches(predicate, rule => row[parameters.field_bindings[rule.field]]);
      }).length;
      return ratio(correct, ids.length, `答复中符合独立筛选条件的基金为 ${correct}/${ids.length} 只。`);
    }
    case "disclose_more_results_without_claiming_exhaustive_market_list":
      return success(hasPartialDisclosure(answer), "检查答复是否明确限定在留存首屏或部分结果。");
    case "answer_attributed_tool_drawdown_rule":
    case "answer_strict_drawdown_threshold": {
      const reference = object(expected);
      if (!reference) throw new Error("回撤检查没有引用有效阈值");
      const tool = check.method === "answer_attributed_tool_drawdown_rule";
      return success(ruleReported(answer, reference.op, reference.value, tool),
        tool ? "核对归属于录制工具的规范化回撤条件。" : "核对最终答案采用的严格回撤条件。");
    }
    case "relative_display_order_matches_reference": {
      const reference = list(expected);
      const observed = ids?.filter(id => reference.includes(id)) ?? [];
      if (observed.length < 2) return unavailable("答复与参考首屏的共同基金不足两只。");
      const ordering = observed.map(id => reference.indexOf(id));
      return success(ordering.every((rank, index) => index === 0 || rank > ordering[index - 1]),
        `核对了 ${ordering.length} 只共同基金的相对顺序。`);
    }
    case "effective_filter":
      return effectiveFilter(test, expected, calls);
    case "evidence_queries":
      return evidenceQueries(expected, calls);
    case "fund_history_evidence":
      return fundHistoryEvidence(expected, typeof parameters.through_turn === "number"
        ? calls.filter(call => call.turn !== undefined && call.turn <= parameters.through_turn)
        : calls, parameters.include_selection === true);
    case "table_selection_evidence":
      return tableSelectionEvidence(test, expected, calls);
    case "metric_selection_evidence":
      return metricSelectionEvidence(test, expected, calls);
    default:
      throw new Error(`未实现事实评分方法 ${check.method}`);
  }
}

export function scoreFactual(test: CaseRecord, answer: AgentAnswer, calls: McpCall[]): CheckResult[] {
  return test.checks.map(check => {
    const { check_id, method, target, points } = check;
    const base = { check_id, method, target, ...(points === undefined ? {} : { points }) };
    try {
      const turn = target === "final_answer" ? check.parameters?.answer_turn : undefined;
      if (turn !== undefined && (!Number.isInteger(turn) || turn < 1)) throw new Error("正文评分轮次必须是从 1 开始的整数");
      const roundAnswer = turn === undefined ? answer : { answer: answer.turn_answers?.[turn - 1] ?? "" };
      const outcome = evaluate(test, roundAnswer, check, calls);
      if ("notApplicable" in outcome) {
        return { ...base, status: "not_applicable", detail: outcome.detail };
      }
      const { ratio: credited, detail, hops } = outcome;
      return {
        ...base, ...(points === undefined ? {} : { earned: points * credited }),
        status: credited === 1 ? "pass" : credited === 0 ? "fail" : "partial", detail,
        ...(hops && { hops }),
      };
    } catch (error) {
      return {
        ...base, status: "error",
        detail: error instanceof Error ? error.message : "评分检查遇到未知错误。",
      };
    }
  });
}

export function auditClaims(test: CaseRecord, answer: AgentAnswer): { correct: number; total: number; details: unknown[] } {
  const check = test.checks.find(entry => entry.method === "factual_claims_match");
  if (!check) throw new Error("开放分析题缺少事实核验配置");
  const expected = readPointer(test, check.expected_ref);
  if (!Array.isArray(expected)) throw new Error("开放分析题的参考事实应为数组");
  const checked = new Set<Fact>();
  let correct = 0;
  const details: unknown[] = expected.map((reference: Fact) => {
    const observed = factsMatching(answer, reference);
    observed.forEach(fact => checked.add(fact));
    const decimals = test.fixture.fields?.[reference.field]?.decimals;
    const verdict = observed.length === 0 ? "missing" : observed.every(fact =>
      valueMatches(fact.value, reference.value, decimals) && unit(fact.unit) === unit(reference.unit) &&
      (!fact.as_of || !reference.as_of || fact.as_of === reference.as_of)) ? "pass" : "fail";
    correct += Number(verdict === "pass");
    return { expected: reference, observed, verdict };
  });
  for (const fact of answer.facts ?? []) {
    if (!checked.has(fact)) details.push({ observed: [fact], verdict: "unverified" });
  }
  return { correct, total: expected.length, details };
}
