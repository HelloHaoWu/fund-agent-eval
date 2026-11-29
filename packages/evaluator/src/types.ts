import type { scoreMultiHop } from "./grading/multi-hop.ts";

export type Scalar = string | number | boolean | null;

export type CheckSpec = {
  check_id: string;
  target: "final_answer" | "trace";
  method: string;
  points?: number;
  expected_ref: string;
  parameters?: Record<string, any>;
};

export type CaseRecord = {
  schema_version: "topic9.eval_case.v2";
  case_id: string;
  task: {
    question: string;
    turns?: string[];
    context: unknown;
    category: string;
    evaluation_type: "factual" | "open_analysis";
    origin: Record<string, unknown>;
  };
  fixture: {
    kind: "frozen_public_data" | "mixed" | "synthetic" | "captured_mcp";
    records: Array<Record<string, unknown>>;
    coverage: string;
    as_of: string | null;
    fields?: Record<string, Record<string, unknown>>;
    description?: string;
  };
  gold: Record<string, any>;
  checks: CheckSpec[];
};

export type AnswerFact = {
  entity_id: string;
  field: string;
  period?: string;
  value: Scalar;
  unit?: string;
  as_of?: string;
};

export type AgentAnswer = {
  answer: string;
  turn_answers?: string[];
  fund_ids?: string[];
  facts?: AnswerFact[];
  as_of?: string;
  coverage?: "complete" | "first_page" | "partial";
  tool_drawdown_rule?: string;
  user_drawdown_rule?: string;
};

export type McpCall = { tool: string; arguments: unknown; result: unknown; turn?: number };

export type CheckResult = {
  check_id: string;
  method: string;
  target: "final_answer" | "trace";
  points?: number;
  earned?: number;
  status: "pass" | "partial" | "fail" | "not_applicable" | "error";
  detail: string;
  handoff?: { previous_choice: string[]; gold_choice: string[]; observed_scope: string[] };
  hops?: ReturnType<typeof scoreMultiHop>["hops"];
  dimensions?: Array<{ id: string; score: 0 | 1 | 2; reason: string; quote: string | null }>;
};
