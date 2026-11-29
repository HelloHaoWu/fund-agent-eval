import { readFileSync } from "node:fs";

type JsonObject = Record<string, unknown>;

export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayError";
  }
}

export type RecordedStep = {
  seq: number;
  stage: string;
  step_id: string;
  parent_step_id: string;
  status: string;
  summary?: JsonObject;
  detail?: JsonObject;
  evidence?: JsonObject;
};

type RawStep = RecordedStep & { raw_call?: JsonObject };
type Direction = "request" | "response";

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function requiredObject(value: unknown, label: string): JsonObject {
  const result = object(value);
  if (!result) throw new ReplayError(`${label}不是 JSON 对象`);
  return result;
}

function parseJson(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ReplayError(`${label}无法解析为 JSON`);
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) throw new ReplayError(`${label}缺失或不是字符串`);
  return value;
}

function readStep(value: unknown, id: number): RawStep {
  const entry = requiredObject(value, `记录 ${id} 的事件`);
  const { seq, stage, step_id, parent_step_id, status } = entry;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    throw new ReplayError(`记录 ${id} 的事件序号无效`);
  }
  return {
    seq,
    stage: requiredString(stage, `记录 ${id} 事件 ${seq} 的阶段`),
    step_id: requiredString(step_id, `记录 ${id} 事件 ${seq} 的标识`),
    parent_step_id: typeof parent_step_id === "string" ? parent_step_id : "",
    status: requiredString(status, `记录 ${id} 事件 ${seq} 的状态`),
    summary: object(entry.summary),
    detail: object(entry.detail),
    evidence: object(entry.evidence),
    raw_call: object(entry.raw_call),
  };
}

function withoutRawCall(step: RawStep): RecordedStep {
  const { raw_call: _rawCall, ...result } = step;
  return structuredClone(result);
}

function isTruncated(capture: JsonObject): boolean {
  if (capture.truncated === true) return true;
  // A retained request may be shorter because specific values were redacted.
  return capture.redacted !== true && typeof capture.bytes === "number" &&
    typeof capture.retained_bytes === "number" && capture.retained_bytes < capture.bytes;
}

function readBody(step: RawStep, direction: Direction): JsonObject {
  const label = `事件 ${step.seq} 的${direction === "request" ? "请求" : "响应"}正文`;
  const capture = object(step.raw_call?.[direction]);
  if (!capture) throw new ReplayError(`${label}未录制`);
  if (isTruncated(capture)) throw new ReplayError(`${label}已截断`);
  if (capture.complete !== true || typeof capture.body !== "string") {
    throw new ReplayError(`${label}未完整保存`);
  }
  return requiredObject(parseJson(capture.body, label), label);
}

// Normalize object key order without changing array order or JSON value types.
function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))) {
    return JSON.stringify(value);
  }
  if (typeof value !== "object" || ancestors.has(value)) {
    throw new ReplayError("回放请求含无效 JSON 值");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${Array.from(value, (item) => canonicalJson(item, ancestors)).join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new ReplayError("回放请求含非 JSON 对象");
    }
    const record = value as JsonObject;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(record[key], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function modelMessage(body: JsonObject, seq: number): JsonObject {
  const label = `模型事件 ${seq} 的回复`;
  const choices = body.choices;
  if (!Array.isArray(choices) || choices.length !== 1) {
    throw new ReplayError(`${label}没有唯一的 choices 项`);
  }
  const choice = requiredObject(choices[0], label);
  if (choice.finish_reason !== "stop") throw new ReplayError(`${label}未正常完成`);
  const message = requiredObject(choice.message, label);
  const content = requiredString(message.content, label).trim();
  const fence = content.match(/^\x60\x60\x60(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60\x60\x60$/i);
  return requiredObject(parseJson(fence?.[1] ?? content, label), label);
}

export class ReplayCase {
  readonly id: number;
  readonly query: string;
  readonly category: string;
  readonly #recorded: RawStep[];

  constructor(value: unknown) {
    const entry = requiredObject(value, "录制条目");
    if (typeof entry.id !== "number" || !Number.isSafeInteger(entry.id) || entry.id < 1) {
      throw new ReplayError("录制条目的编号无效");
    }
    this.id = entry.id;
    this.query = requiredString(entry.query, `记录 ${entry.id} 的问题`);
    this.category = requiredString(entry.category, `记录 ${entry.id} 的分类`);
    const response = object(entry.response);
    const result = object(response?.result);
    const diagnostics = object(result?.structuredContent);
    if (!Array.isArray(diagnostics?.steps) || diagnostics.steps.length === 0) {
      throw new ReplayError(`记录 ${entry.id} 未保存诊断事件`);
    }
    this.#recorded = diagnostics.steps.map((step) => readStep(step, this.id))
      .sort((a, b) => a.seq - b.seq);
    const sequences = new Set(this.#recorded.map((step) => step.seq));
    const identifiers = new Set(this.#recorded.map((step) => step.step_id));
    if (sequences.size !== this.#recorded.length || identifiers.size !== this.#recorded.length) {
      throw new ReplayError(`记录 ${entry.id} 的事件序号或标识重复`);
    }
  }

  #findStep(seq: number): RawStep {
    const step = this.#recorded.find((candidate) => candidate.seq === seq);
    if (!step) throw new ReplayError(`记录 ${this.id} 未保存事件 ${seq}`);
    return step;
  }

  steps(stage?: string): RecordedStep[] {
    return this.#recorded.filter((step) => stage === undefined || step.stage === stage)
      .map(withoutRawCall);
  }

  step(seq: number): RecordedStep {
    return withoutRawCall(this.#findStep(seq));
  }

  model(parentStage: string, occurrence = 0): {
    seq: number;
    output: JsonObject;
    source: "captured_model_response";
  } {
    if (!Number.isSafeInteger(occurrence) || occurrence < 0) {
      throw new ReplayError("模型调用序次必须是非负整数");
    }
    const parents = new Set(this.#recorded.filter((step) => step.stage === parentStage)
      .map((step) => step.step_id));
    const calls = this.#recorded.filter((step) =>
      step.stage === "model.call" && parents.has(step.parent_step_id));
    const call = calls[occurrence];
    if (!call) {
      throw new ReplayError(`记录 ${this.id} 未保存 ${parentStage} 的指定模型调用`);
    }
    const body = readBody(call, "response");
    return { seq: call.seq, output: modelMessage(body, call.seq), source: "captured_model_response" };
  }

  #dataStep(seq: number): RawStep {
    const step = this.#findStep(seq);
    if (step.stage !== "data.http") throw new ReplayError(`事件 ${seq} 不是数据请求`);
    return step;
  }

  httpRequest(seq: number): JsonObject {
    return readBody(this.#dataStep(seq), "request");
  }

  #matchRequest(request: unknown, seq?: number): RawStep {
    const candidate = canonicalJson(requiredObject(request, "回放请求"));
    if (seq !== undefined) {
      const step = this.#dataStep(seq);
      if (canonicalJson(readBody(step, "request")) !== candidate) {
        throw new ReplayError(`提交的请求与事件 ${seq} 的录制请求不一致`);
      }
      return step;
    }

    const matched: RawStep[] = [];
    let incomplete = false;
    for (const step of this.#recorded) {
      if (step.stage !== "data.http") continue;
      let recorded: JsonObject;
      try {
        recorded = readBody(step, "request");
      } catch (error) {
        if (!(error instanceof ReplayError)) throw error;
        incomplete = true;
        continue;
      }
      if (canonicalJson(recorded) === candidate) matched.push(step);
    }
    if (matched.length === 1) return matched[0];
    if (matched.length > 1) throw new ReplayError("录制中有多个完全相同的请求，需要指定事件序号");
    const detail = incomplete ? "，部分请求正文未完整保存" : "";
    throw new ReplayError(`记录 ${this.id} 中找不到完全匹配的数据请求${detail}`);
  }

  http(request: unknown, seq?: number): {
    seq: number;
    body: JsonObject;
    source: "captured_http_body";
  } {
    const step = this.#matchRequest(request, seq);
    return { seq: step.seq, body: readBody(step, "response"), source: "captured_http_body" };
  }

  fundDetail(request: unknown, seq?: number): {
    seq: number;
    factsSeq: number;
    facts: JsonObject[];
    source: "structured_trace_facts";
  } {
    const code = requiredString(object(request)?.secuCode, "基金详情请求的 secuCode");
    const step = this.#matchRequest(request, seq);
    const response = object(step.raw_call?.response);
    if (!response || !isTruncated(response)) {
      throw new ReplayError(`事件 ${step.seq} 没有可由结构化事实补充的截断响应`);
    }
    const parent = this.#recorded.find((candidate) => candidate.step_id === step.parent_step_id);
    if (!parent || parent.stage !== "analysis.facts") {
      throw new ReplayError(`事件 ${step.seq} 缺少对应的结构化事实事件`);
    }
    const analysis = object(object(parent.evidence?.execution)?.analysis);
    if (object(analysis?.subject)?.code !== code ||
        !Array.isArray(analysis?.facts) || analysis.facts.length === 0) {
      throw new ReplayError(`事件 ${parent.seq} 缺少可核对的基金事实快照`);
    }
    const facts = analysis.facts.map((value: unknown) => {
      const fact = requiredObject(value, `事件 ${parent.seq} 中的基金事实`);
      if (object(fact.entity)?.code !== code || typeof fact.field !== "string" ||
          !Object.hasOwn(fact, "value")) {
        throw new ReplayError(`事件 ${parent.seq} 中的基金事实与请求主体不一致或缺少值`);
      }
      return fact;
    });
    return {
      seq: step.seq,
      factsSeq: parent.seq,
      facts: structuredClone(facts),
      source: "structured_trace_facts",
    };
  }
}

export class Replay {
  readonly #cases: ReplayCase[];

  constructor(tracePath: string) {
    let source: string;
    try {
      source = readFileSync(tracePath, "utf8");
    } catch {
      throw new ReplayError("无法读取本地 MCP 录制文件");
    }
    const payload = parseJson(source.replace(/^\uFEFF/, ""), "MCP 录制文件");
    if (!Array.isArray(payload) || payload.length === 0) {
      throw new ReplayError("MCP 录制文件应包含非空的记录数组");
    }
    this.#cases = payload.map((entry) => new ReplayCase(entry));
  }

  getCase(question: string | number): ReplayCase {
    const matches = this.#cases.filter((entry) =>
      typeof question === "number" ? entry.id === question : entry.query === question);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new ReplayError("同一个问题或编号有多条录制，无法唯一定位");
    throw new ReplayError("找不到此问题或编号的真实 MCP 录制");
  }
}
