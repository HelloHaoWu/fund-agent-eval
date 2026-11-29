import { ReplayError, type Replay } from '../data/replay.ts'
import type { ToolOutcome, Trace } from '../trace.ts'

type JsonObject = Record<string, unknown>
type Capture = ReturnType<Replay['getCase']>
type Entity = { code: string; name: string }

function object(value: unknown, label: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ReplayError(`基金分析录制缺少对象 ${label}。`)
  }
  return value as JsonObject
}

function read(value: unknown, ...path: string[]): unknown {
  for (const part of path) value = object(value, path.join('.'))[part]
  return value
}

function list(value: unknown, label: string): JsonObject[] {
  if (!Array.isArray(value)) throw new ReplayError(`基金分析录制缺少数组 ${label}。`)
  return value.map(item => object(item, label))
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ReplayError(`基金分析录制缺少文本 ${label}。`)
  }
  return value
}

function step(capture: Capture, stage: string) {
  const matches = capture.steps(stage)
  if (matches.length !== 1) throw new ReplayError(`基金分析录制中无法唯一定位 ${stage}。`)
  return matches[0]
}

function stageAnalysis(capture: Capture, stage: string) {
  return object(read(step(capture, stage).evidence, 'execution', 'analysis'), stage)
}

function body(value: JsonObject) {
  const text = JSON.stringify(value)
  const bytes = Buffer.byteLength(text)
  return { body: text, bytes, retained_bytes: bytes, complete: true }
}

function findEntity(capture: Capture, subject: string, trace: Trace): Entity {
  const lookup = trace.add('analysis.lookup', { parent: trace.execution, summary: { target: 'fund' } })
  const resolve = trace.add('entity.resolve', {
    parent: lookup, detail: { input: { target: 'fund', query: subject } },
  })
  const recordedSearch = step(capture, 'entity.search')
  const search = trace.add('entity.search', {
    parent: resolve, category: 'tool', evidence: { query: { input: { query: subject } } },
  })
  const recalls = capture.steps('data.http').filter(item => item.parent_step_id === recordedSearch.step_id)
  if (recalls.length === 0) throw new ReplayError('基金分析录制缺少实体检索回包。')
  const entities = new Map<string, Entity>()
  for (const recall of recalls) {
    const request = capture.httpRequest(recall.seq)
    if (request.query !== subject) throw new ReplayError('实体检索问句与录制不一致。')
    const reply = capture.http(request, recall.seq)
    const rows = list(read(reply.body, 'data', 'rows'), '实体召回结果')
    for (const row of rows) {
      const entity = {
        code: string(read(row, 'source', 'secucode'), '实体代码'),
        name: string(read(row, 'source', 'chiname'), '实体名称'),
      }
      if (!entities.has(entity.code)) entities.set(entity.code, entity)
    }
    trace.add('data.http', {
      parent: search,
      category: 'tool',
      summary: { http_status: recall.summary?.http_status, replayed: true },
      raw_call: { request: body(request), response: body(reply.body) },
      provenance: reply.source,
    })
  }

  const candidates = [...entities.values()]
  resolve.detail = { input: { target: 'fund', query: subject }, output: { candidates } }
  search.summary = { counts: { tool_calls: recalls.length, items: candidates.length }, target: 'fund' }
  search.evidence = {
    query: { operation: 'entity.search', target: 'fund', input: { query: subject }, output: { candidates } },
  }
  const review = trace.add('entity.review', {
    parent: lookup, category: 'model', detail: { input: { candidates } },
  })
  const decision = capture.model('entity.review')
  trace.add('model.call', {
    parent: review,
    category: 'model',
    detail: { output: decision.output },
    evidence: { recorded_model_seq: decision.seq },
    provenance: decision.source,
  })
  const index = decision.output.candidate_index
  const entity = typeof index === 'number' && Number.isInteger(index) ? candidates[index - 1] : undefined
  const capturedEntities = list(read(step(capture, 'entity.review.decode').detail,
    'output', 'understanding', 'entities'), '解码后的基金实体')
  if (!entity || capturedEntities.length !== 1 || capturedEntities[0].code !== entity.code ||
      capturedEntities[0].name !== entity.name) {
    throw new ReplayError('召回候选与录制的实体消歧结果不一致。')
  }
  trace.add('entity.review.decode', {
    parent: lookup, detail: { input: { candidate_index: index }, output: { entities: [entity] } },
  })
  return entity
}

export function runFundAnalysis(question: string, replay: Replay, trace: Trace): ToolOutcome {
  const capture = replay.getCase(question)
  if (capture.category !== 'fund_analysis') throw new ReplayError('录制中该题不属于基金分析。')
  trace.add('analysis.preparation', {
    parent: trace.execution, detail: { input: { target: 'fund', question } },
  })
  const interpretation = trace.add('analysis.interpret', {
    parent: trace.execution, category: 'model', detail: { input: { question } },
  })
  const model = capture.model('analysis.interpret')
  trace.add('model.call', {
    parent: interpretation,
    category: 'model',
    detail: { output: model.output },
    evidence: { recorded_model_seq: model.seq },
    provenance: model.source,
  })
  const understanding = object(read(step(capture, 'analysis.interpret.decode').detail,
    'output', 'understanding'), '基金分析问题')
  const subject = string(read(understanding, 'analysis', 'subject', 'name'), '基金主体')
  const parsedRequests = list(read(understanding, 'analysis', 'requests'), '解码后的请求')
  const rawRequests = list(model.output.requests, '原始模型请求')
  const field = string(parsedRequests[0]?.field, '基金分析字段')
  if (parsedRequests.length !== 1 || rawRequests.length !== 1 ||
      `fund.${rawRequests[0].field}` !== field || read(model.output, 'subject', 'name') !== subject) {
    throw new ReplayError('模型回复与解码后的基金分析请求不一致。')
  }
  trace.add('analysis.interpret.decode', {
    parent: trace.execution, detail: { output: { understanding } },
  })
  const plan = list(stageAnalysis(capture, 'analysis.plan').plan, '基金分析计划')
  const requested = plan.find(item => item.field === field && item.origin === 'requested')
  if (!requested) throw new ReplayError('基金分析计划没有用户请求的字段。')
  trace.add('analysis.plan', {
    parent: trace.execution, evidence: { execution: { analysis: { contract: 'analysis.v3', plan } } },
  })

  let entity: Entity | undefined
  let facts: JsonObject[] = []
  let status: 'ok' | 'pending_contract'
  let text: string
  let reason = ''
  let sourceRawTruncated = false
  if (requested.availability === 'pending_contract') {
    const outcomes = list(stageAnalysis(capture, 'analysis.result').outcomes, '基金分析结果状态')
    const outcome = outcomes.find(item => item.field === field && item.status === 'pending_contract')
    if (!outcome) throw new ReplayError('基金分析录制缺少字段未接入的说明。')
    reason = string(outcome.reason, '字段未接入的原因')
    status = 'pending_contract'
    text = `关于${subject}的${string(requested.name, '字段名称')}，${reason}`
  } else if (requested.availability === 'available' && field === 'fund.latest_size') {
    entity = findEntity(capture, subject, trace)
    const recordedFacts = step(capture, 'analysis.facts')
    const detailCalls = capture.steps('data.http').filter(item => item.parent_step_id === recordedFacts.step_id)
    if (detailCalls.length !== 1) throw new ReplayError('基金分析录制未保留唯一的详情调用。')
    const request = { secuCode: entity.code }
    const query = trace.add('analysis.facts', {
      parent: trace.execution, category: 'tool',
      evidence: { query: { input: { entities: [entity], fields: plan.map(item => item.field) } } },
    })
    const detail = capture.fundDetail(request, detailCalls[0].seq)
    facts = list(detail.facts, '截断详情响应的结构化事实')
    sourceRawTruncated = true
    query.evidence = {
      query: {
        operation: 'analysis.facts',
        target: 'fund',
        input: { entities: [entity], fields: plan.map(item => item.field) },
        output: { entities: [entity], returned: facts.length },
      },
    }
    trace.add('data.http', {
      parent: query,
      category: 'tool',
      summary: { http_status: detailCalls[0].summary?.http_status, replayed: true },
      raw_call: { request: body(request), response: { truncated: true } },
      evidence: { recorded_http_seq: detail.seq, recorded_facts_seq: detail.factsSeq },
      provenance: detail.source,
    })
    const size = facts.find(item => item.field === field)
    if (!size || typeof size.value !== 'number' || !Number.isFinite(size.value) ||
        read(size, 'entity', 'code') !== entity.code) {
      throw new ReplayError('基金规模与消歧后的基金代码不一致。')
    }
    const unit = string(size.unit, '基金规模单位')
    const date = string(read(size, 'time', 'as_of'), '基金规模统计日期')
    status = 'ok'
    text = `${entity.name}（${entity.code}）的基金规模为 **${size.value.toFixed(2)}${unit}**（统计日期 ${date}）。`
  } else {
    throw new ReplayError(`基金分析录制没有可用的 ${field} 详情。`)
  }

  const businessStatus = status === 'ok' ? 'ok' : 'partial'
  const returned = Number(businessStatus === 'ok')
  const outcomes = [{
    field,
    name: requested.name,
    plan_id: requested.id,
    status,
    reason,
    request_ids: requested.request_ids,
  }]
  const analysis = {
    contract: 'analysis.v3',
    subject: entity ?? null,
    plan,
    facts,
    outcomes,
    coverage: {
      gap_count: 0, partial_requests: 0, planned_fields: plan.length, request_count: 1, returned_entities: returned,
      returned_facts: facts.length, satisfied_requests: returned, unmet_requests: 1 - returned,
    },
    render_mode: 'deterministic',
    rag_status: 'not_requested',
  }
  const evidence = {
    phase: 'completed', coverage: businessStatus, requested: 1, returned, verified: returned,
    ...(entity && { entities: [entity] }), analysis, summary_mode: 'deterministic',
  }
  trace.add('analysis.assemble', {
    parent: trace.execution, summary: { business_status: businessStatus },
    evidence: { execution: { ...evidence, phase: 'assembled' } },
  })
  trace.add('analysis.result', {
    parent: trace.execution, summary: { business_status: businessStatus },
    detail: { output: { text } }, evidence: { execution: evidence },
  })
  return { text, businessStatus, understanding, evidence, sourceRawTruncated }
}
