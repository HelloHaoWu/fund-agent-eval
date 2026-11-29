import type { AgentAnswer, AnswerFact, CaseRecord } from "./types.ts";

function object(input: unknown): Record<string, unknown> | undefined {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown> : undefined;
}

function parseFact(input: unknown): AnswerFact | undefined {
  const fact = object(input);
  if (!fact || typeof fact.entity_id !== "string" || !fact.entity_id.trim() ||
      typeof fact.field !== "string" || !fact.field.trim()) return;
  const value = fact.value;
  if (value !== null && typeof value !== "string" && typeof value !== "boolean" &&
      (typeof value !== "number" || !Number.isFinite(value))) return;
  return {
    entity_id: fact.entity_id.trim(),
    field: fact.field.trim(),
    value,
    ...(typeof fact.period === "string" && { period: fact.period.trim() }),
    ...(typeof fact.unit === "string" && { unit: fact.unit.trim() }),
    ...(typeof fact.as_of === "string" && { as_of: fact.as_of.trim() }),
  };
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function parseAnswer(output: string): {
  answer: AgentAnswer; format: "json" | "json_suffix" | "prose"; leading_prose?: string;
} {
  const text = output.trim();
  const clean = text.replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*)\s*\x60\x60\x60$/i, "$1");
  let raw = parseObject(clean);
  let format: "json" | "json_suffix" = "json";
  let leadingProse: string | undefined;
  if (!raw) {
    // DSH sometimes renders a human-readable answer and appends the requested JSON.
    // Only accept a single terminal fenced block, so earlier examples are never scored.
    const blocks = [...text.matchAll(/^\x60\x60\x60json[ \t]*\r?\n([\s\S]*?)^\x60\x60\x60[ \t]*$/gim)];
    if (blocks.length === 1 && blocks[0].index + blocks[0][0].length === text.length) {
      raw = parseObject(blocks[0][1]);
      format = "json_suffix";
      leadingProse = text.slice(0, blocks[0].index).trim();
    }
  }
  if (!raw || typeof raw.answer !== "string" || !raw.answer.trim()) {
    return { answer: { answer: output }, format: "prose" };
  }
  const coverage = raw.coverage === "complete" || raw.coverage === "first_page" || raw.coverage === "partial"
    ? raw.coverage : undefined;
  const fundIds = Array.isArray(raw.fund_ids) && raw.fund_ids.every(id => typeof id === "string" && id.trim())
    ? raw.fund_ids.map(id => id.trim()) : undefined;
  const facts = Array.isArray(raw.facts) ? raw.facts.flatMap(item => {
    const fact = parseFact(item);
    return fact ? [fact] : [];
  }) : undefined;
  return {
    format,
    ...(leadingProse && { leading_prose: leadingProse }),
    answer: {
      answer: raw.answer,
      ...(fundIds && { fund_ids: fundIds }),
      ...(facts && { facts }),
      ...(coverage && { coverage }),
      ...(typeof raw.as_of === "string" && { as_of: raw.as_of }),
      ...(typeof raw.tool_drawdown_rule === "string" && { tool_drawdown_rule: raw.tool_drawdown_rule }),
      ...(typeof raw.user_drawdown_rule === "string" && { user_drawdown_rule: raw.user_drawdown_rule }),
    },
  };
}

const labels: Record<string, string> = {
  "fund.latest_size": "基金规模",
  unit_nav: "单位净值",
  daily_growth_pct: "日增长率",
  first_date: "区间首笔记录日期",
  first_unit_nav: "区间首笔单位净值",
  last_date: "区间末笔记录日期",
  last_unit_nav: "区间末笔单位净值",
  start_date: "期初日期",
  start_unit_nav: "期初单位净值",
  end_date: "期末日期",
  end_unit_nav: "期末单位净值",
  unit_nav_change_pct: "单位净值变动百分比",
};

function fieldVocabulary(test: CaseRecord): Array<Record<string, string>> {
  const marked = test.checks.flatMap(check => {
    const binding = check.parameters;
    if (typeof binding?.field !== "string") return [];
    const key = typeof binding.record_ref === "string" ? binding.record_ref.replace(/^#?\//, "").replaceAll("/", ".") : "";
    const label = test.fixture.fields?.[key]?.label;
    return [{
      field: binding.field,
      label: typeof label === "string" ? label : labels[binding.field] ?? binding.field,
      ...(typeof binding.period === "string" && { period: binding.period }),
    }];
  });
  if (marked.length || test.task.evaluation_type !== "open_analysis") return marked;
  return Object.entries(test.fixture.fields ?? {}).flatMap(([field, descriptor]) =>
    typeof descriptor.label === "string" ? [{
      field, label: descriptor.label,
      ...((field === "tracking_error_1y_pct" || Array.isArray(object(test.task.context)?.evidence_requests)) &&
        typeof descriptor.period === "string" && { period: descriptor.period }),
    }] : []);
}

export function answerInstructions(test: CaseRecord, useTableQueries = false): string {
  if (useTableQueries) return "";
  const extras: string[] = [];
  const context = object(test.task.context);
  const scoped = Array.isArray(context?.evidence_requests);
  if (test.task.context !== null && test.task.context !== undefined) {
    extras.push("随题上下文：" + JSON.stringify(test.task.context));
  }
  if (test.task.question.startsWith("这三只基金里") || test.task.question.includes("这两只 ETF")) {
    const scope = test.fixture.records.map(row => ({ fund_id: row.fund_id, name: row.name }));
    extras.push("题面所指的候选范围：" + JSON.stringify(scope));
  }
  const vocabulary = fieldVocabulary(test);
  if (vocabulary.length) extras.push("填写 facts 时可用的字段名：" + JSON.stringify(vocabulary));
  return [
    scoped
      ? "请使用基金 MCP 查询随题上下文中的资料。每个资料入口指定了工具和 question，调用时逐字传该入口的 question，省略 context 或传 null。回包是用于判断的原始资料。根据原问题自行选证据、核对口径、筛选或计算。"
      : "你在参加基金问答评测。请使用已注册的基金 MCP 取数，然后回答原问题。基金工具的 question 必须逐字传入原问题本身，省略 context 或传 null。不要把这些格式说明、随题上下文或你的推理拼进工具参数。",
    "只使用基金 MCP 和题面提供的资料，勿读取本地题库或寻找评测答案。出现工具缺项时，在回答中如实说明。",
    "已获得作答所需的数据后直接回答，正文用简明中文说明必要的证据和取舍。",
    "最终输出一个 JSON 对象。answer 是给用户的完整中文答复。fund_ids 是答案中入选或被查询的基金代码数组，保留字符串及前导零，明确无筛选结果时填 []。facts 只记录 answer 采用的事实，每项包括 entity_id、field、value，已知时附 period、unit、as_of。百分比数值以百分点表达，如 4% 填 value 4、unit %。仅在正文清楚陈述时填写 as_of 和 coverage（complete、first_page 或 partial）。",
    "如果你确实在正文分别说明了工具的回撤规则和自己的筛选结论，可原样写入 tool_drawdown_rule、user_drawdown_rule。无该内容则省略。结构化项目和正文应一致。",
    ...extras,
  ].join("\n\n");
}
