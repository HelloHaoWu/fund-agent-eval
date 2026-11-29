import { ReplayError, type Replay } from '../data/replay.ts'
import type { ToolOutcome, Trace } from '../trace.ts'

type RecordValue = Record<string, unknown>
type Rule =
  | { field: 'class.second'; op: 'eq'; value: string }
  | { field: 'size'; op: 'gte' | 'gt'; value: number; unit: '亿元' }
  | { field: 'maximum_drawdown'; op: 'lte' | 'lt'; value: number; unit: '%'; period: 'P1Y' }
type Where = Rule | { all: Where[] } | { any: Where[] }
type Requirement = { id: string; rule: Rule }

export interface FundSelectionCandidate {
  category_l2: string
  size_cny_100m: number
  max_drawdown_1y_pct: number
}

interface Fund extends FundSelectionCandidate {
  code: string
  name: string
  sizeDate: string
  return1m: number
}

const sizeField = 'marketValue'
const drawdownField = 'maximumDrawdownFList.maximumDrawdown12'
const returnField = 'cumulativeReturnFList.cumulativeReturn1'
const returnLabel = '区间收益率（近1个月）'
const drawdownLabel = '最大回撤率（近1年）'
const defaultStatus = { field: 'status', kind: 'default', op: 'eq', source_origin: 'system_default', value: '存续中' }
const sortPlan = [{
  dir: 'desc', field: '区间收益率', period: 'P1M',
  source: '当前计划实际采用的默认排序', source_origin: 'system_default',
}]
const notes = ['离线回放使用两个已捕获候选页，跨分支去重后按近一月收益率排序。']
const displayFields = [
  'secucode', 'nameAbbr', sizeField, drawdownField, 'fundTypeSecond', 'secondClassTypeList',
  'listedState', returnField, 'singleweekPct', 'firstClassTypeList', 'firstClassType',
]
const publicFields = [
  'name', 'size', 'maximumDrawdown12', 'class.second', 'status', 'cumulativeReturn1',
  'seven_day_annualized_yield', 'class.first',
]
const expectedDisplay = ['name', 'size', 'maximum_drawdown']

function object(value: unknown, label: string): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReplayError(label + '应为对象。')
  return value as RecordValue
}

function records(value: unknown, label: string): RecordValue[] {
  if (!Array.isArray(value)) throw new ReplayError(label + '应为数组。')
  return value.map(item => object(item, label + '条目'))
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ReplayError(label + '缺少文本值。')
  return value
}

function number(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ReplayError(label + '缺少有效数值。')
  return value
}

function parseWhere(value: unknown): Where {
  const node = object(value, '筛选条件')
  if ('all' in node || 'any' in node) {
    if ('all' in node && 'any' in node) throw new ReplayError('条件节点同时包含 AND 与 OR。')
    const children = 'all' in node ? node.all : node.any
    if (!Array.isArray(children) || !children.length) throw new ReplayError('条件分组不能为空。')
    const parsed = children.map(parseWhere)
    return 'all' in node ? { all: parsed } : { any: parsed }
  }
  const { field, op, unit, period } = node
  if (field === 'class.second' && op === 'eq') return { field, op, value: text(node.value, '二级分类') }
  if (field === 'size' && (op === 'gte' || op === 'gt') && unit === '亿元') {
    return { field, op, unit, value: number(node.value, '规模阈值') }
  }
  if (field === 'maximum_drawdown' && (op === 'lte' || op === 'lt') && unit === '%' && period === 'P1Y') {
    return { field, op, unit, period, value: number(node.value, '回撤阈值') }
  }
  throw new ReplayError('当前回放缺少该筛选条件的字段绑定或统计口径。')
}

function valueOf(rule: Rule, fund: FundSelectionCandidate) {
  if (rule.field === 'class.second') return fund.category_l2
  if (rule.field === 'size') return fund.size_cny_100m
  return fund.max_drawdown_1y_pct
}

function matches(rule: Rule, fund: FundSelectionCandidate): boolean {
  const value = valueOf(rule, fund)
  if (rule.op === 'eq') return value === rule.value
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ReplayError('候选的筛选字段无有效数值。')
  switch (rule.op) {
    case 'gt': return value > rule.value
    case 'gte': return value >= rule.value
    case 'lt': return value < rule.value
    case 'lte': return value <= rule.value
  }
}

function matchesTree(where: Where, fund: FundSelectionCandidate): boolean {
  if ('all' in where) return where.all.every(node => matchesTree(node, fund))
  if ('any' in where) return where.any.some(node => matchesTree(node, fund))
  return matches(where, fund)
}

/** 独立比较原录制条件与标准策略，保持历史候选不变。 */
export function matchesFundSelectionWhere(where: unknown, candidate: FundSelectionCandidate): boolean {
  return matchesTree(parseWhere(where), candidate)
}

function branches(where: Where, id = '/where'): Requirement[][] {
  if ('any' in where) return where.any.flatMap((child, index) => branches(child, id + '/any/' + index))
  if ('all' in where) {
    let result: Requirement[][] = [[]]
    for (const [index, child] of where.all.entries()) {
      const next = branches(child, id + '/all/' + index)
      if (result.length * next.length > 32) throw new ReplayError('筛选条件超出已支持的分支规模。')
      result = result.flatMap(branch => next.map(suffix => [...branch, ...suffix]))
    }
    return result
  }
  return [[{ id, rule: where }]]
}

function markRules(where: Where): RecordValue {
  if ('all' in where) return { all: where.all.map(markRules) }
  if ('any' in where) return { any: where.any.map(markRules) }
  return { ...where, kind: 'hard', priority: 'normal' }
}

function publicRule(rule: Rule) {
  return { ...rule, field: rule.field === 'maximum_drawdown' ? 'maximumDrawdown12' : rule.field }
}

function criterion(rule: Rule) {
  if (rule.field === 'class.second') return '基金二级分类=' + rule.value
  if (rule.field === 'size') return '基金规模' + (rule.op === 'gte' ? '≥' : '>') + rule.value + '亿元'
  return drawdownLabel + (rule.op === 'lte' ? '≤' : '<') + rule.value + '%'
}

function wireFilter(rule: Rule) {
  if (rule.field === 'class.second') return { field: 'secondClassTypeList', condition: 'in', value: [rule.value] }
  // 语义层谓词与采集到的网关编码独立保留。
  if (rule.field === 'size') return { field: sizeField, condition: 'gt', value: [String(rule.value)] }
  return { field: drawdownField, condition: 'lt', value: [String(rule.value / 100)] }
}

function wireRequest(rules: Requirement[], pageSize: number) {
  return {
    source: 'app', indexTypeCode: 1,
    filter: [{ field: 'listedState', condition: 'eq', value: ['1'] }, ...rules.map(({ rule }) => wireFilter(rule))],
    displayFields,
    orderBy: { field: returnField, condition: 'desc' },
    limit: 0, pageCount: pageSize, pageIndex: 1, message: 'fund selection query',
  }
}

function rowsFromBody(body: RecordValue) {
  if (body.code !== 200) throw new ReplayError('录制中的基金候选页未成功返回。')
  const data = object(body.data, '候选页')
  const sizeDate = text(records(data.head, '候选页表头').find(field => field.key === 'size')?.date, '规模统计日期')
  const capturedRows = records(data.records, '候选页记录')
  const total = number(data.total, '候选页总数')
  if (!Number.isSafeInteger(total) || total < capturedRows.length || data.size !== capturedRows.length) {
    throw new ReplayError('候选页计数与留存记录不一致。')
  }
  const rows: Fund[] = capturedRows.map(row => ({
    code: text(row.secucode, '基金代码'),
    name: text(row.nameAbbr, '基金简称'),
    category_l2: text(row.fundTypeSecond, '二级分类'),
    size_cny_100m: number(row.size, '基金规模'),
    max_drawdown_1y_pct: number(row[drawdownField], '近一年最大回撤'),
    return1m: number(row[returnField], '近一月收益率'),
    sizeDate,
  }))
  if (new Set(rows.map(row => row.code)).size !== rows.length) throw new ReplayError('候选页有重复基金代码。')
  return { rows, total }
}

function capturedBody(data: RecordValue) {
  const body = JSON.stringify(data)
  const bytes = Buffer.byteLength(body)
  return { body, bytes, retained_bytes: bytes, complete: true }
}

const entity = ({ code, name }: Fund) => ({ code, name })

function matchResults(fund: Fund, requirements: Requirement[], prefix: string) {
  return requirements.map(({ id, rule }, index) => {
    const satisfied = matches(rule, fund)
    const fact = {
      id: prefix + 'F' + (index + 1), entity: entity(fund), field: publicRule(rule).field,
      requirement_id: id, value: valueOf(rule, fund), status: 'available',
      source: 'captured_http_body',
      ...('unit' in rule && { unit: rule.unit }),
      ...('period' in rule && { period: rule.period }),
      ...(rule.field === 'size' && { as_of: fund.sizeDate }),
    }
    return { fact, match: { entity: entity(fund), requirement_id: id, status: satisfied ? 'satisfied' : 'rejected' } }
  })
}

function render(funds: Fund[], criteria: string, hasMore: boolean) {
  const header = [
    '| 基金 | 基金规模 | 最大回撤率（近1年） | 展示基金二级分类 | 区间收益率（近1个月） |',
    '| --- | --- | --- | --- | --- |',
  ]
  const rows = funds.map(row => '| ' + row.name + '（' + row.code + '） | ' +
    row.size_cny_100m.toFixed(2) + '亿元（' + row.sizeDate + '） | ' +
    row.max_drawdown_1y_pct.toFixed(2) + '% | ' + row.category_l2 + ' | ' + row.return1m.toFixed(2) + '% |')
  const order = '结果按' + returnLabel + '降序（本页结果内）排列。'
  const scope = ' 本回放仅包含已捕获的候选页。'
  return [
    '以下 ' + funds.length + ' 只基金：',
    [...header, ...rows].join('\n'),
    '实际按' + criteria + '筛选。',
    order + (hasMore ? ' 本页尚未列完结果。' : '') + scope,
  ].join('\n\n')
}

export function runFundSelection(question: string, replay: Replay, trace: Trace): ToolOutcome {
  const source = replay.getCase(question)
  const parent = trace.execution
  trace.add('selection.sidecars', { parent, summary: { target: 'fund', counts: { items: 0, requirements: 0 } } })
  const preparation = trace.add('selection.preparation', {
    parent, summary: { target: 'fund' }, detail: { input: { question, target: 'fund' }, output: { fields: publicFields } },
  })
  const interpret = trace.add('selection.interpret', { parent, category: 'model', summary: { attempt: 'initial' } })
  const model = source.model('selection.interpret')
  trace.add('model.call', {
    parent: interpret, category: 'model', provenance: model.source,
    detail: { source_seq: model.seq, output: model.output },
  })
  const where = parseWhere(model.output.where)
  const display = records(model.output.display, '模型展示字段').map(({ field, unit, period }) => ({
    field: text(field, '展示字段'),
    unit: typeof unit === 'string' ? unit : undefined,
    period: typeof period === 'string' ? period : undefined,
  }))
  if (display.map(field => field.field).join('|') !== expectedDisplay.join('|') ||
      display[1].unit !== '亿元' || display[2].unit !== '%' || display[2].period !== 'P1Y') {
    throw new ReplayError('模型展示字段与已捕获页面的统计口径不匹配。')
  }
  const compiled = branches(where)
  const required = [...new Map(compiled.flat().map(requirement => [requirement.id, requirement])).values()]
  const displays = display.map(({ field, period }, index) => ({
    field, id: '/display/' + index, role: 'display', ...(period && { period }),
  }))
  const understanding = {
    display: display.map(({ field, period }) => period ? field + '（' + period + '）' : field),
    requirements: [
      ...required.map(({ id, rule }) => ({
        id, field: rule.field, kind: 'hard', ...('period' in rule && { period: rule.period }),
      })),
      ...displays,
    ],
    where: markRules(where),
  }
  trace.add('selection.interpret.decode', {
    parent, summary: { attempt: 'initial', decode_mode: 'direct.display_unit', outcome: 'accepted' },
    detail: { input: { model_step_seq: model.seq }, output: { understanding } },
  })
  const limit = 10
  const criteria = compiled.map(branch => '（' + branch.map(({ rule }) => criterion(rule)).join(' 且 ') + '）').join('或')
  const branchDetails = compiled.map((branch, index) => ({
    group: '结果（条件' + (index + 1) + '）',
    branch,
    where: { all: [{ all: branch.map(({ rule }) => publicRule(rule)) }, defaultStatus] },
  }))
  trace.add('selection.compile', {
    parent, summary: { target: 'fund', counts: { branches: compiled.length, requirements: required.length } },
    detail: {
      context_step_id: preparation.step_id,
      input: { target: 'fund', understanding },
      output: { execution: { phase: 'planned', branches: branchDetails, criteria: [criteria, '默认范围：存续中'], limit, sort: sortPlan } },
    },
  })
  const pages = branchDetails.map(branch => {
    const request = wireRequest(branch.branch, limit)
    const capture = source.http(request)
    return { ...branch, request, capture, ...rowsFromBody(capture.body) }
  })
  const captureOrder = [...pages].sort((a, b) => a.capture.seq - b.capture.seq)
  const scanned = pages.reduce((sum, page) => sum + page.rows.length, 0)
  const candidates = trace.add('selection.candidates', {
    parent, summary: { target: 'fund', counts: { candidates: scanned, queries: pages.length }, outcome: 'completed' },
  })
  const querySteps = captureOrder.map(page => trace.add('selection.query', {
    parent: candidates, category: 'tool', summary: { target: 'fund', item_count: page.rows.length },
    evidence: {
      query: {
        operation: 'selection.query', target: 'fund',
        input: { group: page.group, where: page.where, fields: publicFields, limit, page: 1,
          sort: [{ field: 'cumulativeReturn1', period: 'P1M', dir: 'desc' }] },
        output: { entities: page.rows.map(entity), returned: page.rows.length, raw_count: page.rows.length, total: page.total },
      },
    },
  }))
  captureOrder.forEach((page, index) => trace.add('data.http', {
    parent: querySteps[index], category: 'tool', provenance: page.capture.source,
    summary: { http_status: 200, counts: { http_attempts: 1 } },
    detail: { source_seq: page.capture.seq, mapping: 'public_predicates_to_recorded_wire' },
    raw_call: { request: capturedBody(page.request), response: capturedBody(page.capture.body) },
  }))
  const verified = pages.map(page => {
    const accepted = page.rows.filter(row => page.branch.every(({ rule }) => matches(rule, row)))
    const evaluation = page.rows.flatMap((row, index) => matchResults(row, page.branch, 'V' + (index + 1)))
    const counts = { candidates: page.rows.length, accepted: accepted.length, rejected: page.rows.length - accepted.length, missing: 0 }
    trace.add('selection.verify', {
      parent: candidates, summary: { counts },
      detail: {
        input: { group: page.group, rules: page.branch, source_seq: page.capture.seq },
        output: { execution: { phase: 'completed', entities: accepted.map(entity),
          facts: evaluation.map(({ fact }) => fact), matches: evaluation.map(({ match }) => match) } },
      },
    })
    return { ...page, accepted: new Map(accepted.map(row => [row.code, row])) }
  })
  const unique = new Map<string, Fund>()
  for (const { accepted } of verified) {
    for (const [code, row] of accepted) {
      const existing = unique.get(code)
      if (existing && JSON.stringify(existing) !== JSON.stringify(row)) throw new ReplayError('同一基金的跨页口径或数值不一致。')
      unique.set(code, row)
    }
  }
  const ranked = [...unique.values()].sort((a, b) => b.return1m - a.return1m)
  const displayed = ranked.slice(0, limit)
  const retained = ranked.slice(limit)
  const sourceExhausted = pages.every(page => page.total === page.rows.length)
  const hasMore = retained.length > 0 || !sourceExhausted
  const checks = displayed.flatMap((row, index) => {
    const applicable = verified.filter(page => page.accepted.has(row.code)).flatMap(page => page.branch)
    return matchResults(row, applicable, 'S' + (index + 1))
  })
  const facts = [
    ...checks.map(({ fact }) => fact),
    ...displayed.map((row, index) => ({
      id: 'S' + (index + 1) + 'O1', entity: entity(row), field: 'interval_return',
      value: row.return1m, unit: '%', period: 'P1M', requirement_id: '/default_sort/0',
      status: 'available', source: 'captured_http_body',
    })),
    ...displayed.map((row, index) => ({
      id: 'S' + (index + 1) + 'D3', entity: entity(row), field: 'class.second',
      value: row.category_l2, status: 'available', source: 'captured_http_body',
    })),
  ]
  const requirements = [
    ...required.map(({ id, rule }) => ({
      id, field: rule.field, role: 'filter', kind: 'hard', text: criterion(rule),
      capability: 'available', execution_mode: 'native_filter',
      status: checks.some(({ match }) => match.requirement_id === id) ? 'satisfied' : 'not_observed',
      ...('period' in rule && { period: rule.period }),
    })),
    ...displays.map(item => ({
      ...item, kind: 'hard', capability: 'available', execution_mode: 'projection',
      status: displayed.length ? 'satisfied' : 'not_observed',
    })),
  ]
  const actualCriteria = compiled.map(branch =>
    '（' + [...branch.map(({ rule }) => criterion(rule)), '运行状态=存续中'].join(' 且 ') + '）').join('或')
  const resultText = render(displayed, actualCriteria, hasMore)
  const outcome = trace.add('selection.result', {
    parent, summary: { business_status: 'ok', outcome: 'rendered_results',
      counts: { accepted: displayed.length, items: displayed.length, missing: 0 } },
    detail: { input: { limit, target: 'fund' },
      output: { execution: { returned: displayed.length, verified: displayed.length, unique_verified: unique.size,
        has_more: hasMore, displayed_fund_codes: displayed.map(row => row.code) } } },
  })
  const cursor = { captured_remaining: retained.length, replayable: false, source_exhausted: sourceExhausted }
  trace.add('selection.cursor.store', {
    parent: outcome, provenance: 'derived_from_captured_pages',
    summary: { target: 'fund', counts: { items: retained.length } },
    detail: { ...cursor, retained_fund_codes: retained.map(row => row.code) },
  })
  return {
    text: resultText,
    businessStatus: 'ok',
    understanding,
    evidence: {
      criteria: [criteria, '默认范围：存续中'],
      returned: displayed.length, scanned, verified: displayed.length, unique_verified: unique.size,
      limit, summary_mode: 'rendered_results', phase: 'completed', notes, queries: pages.length,
      has_more: hasMore, source_exhausted: sourceExhausted,
      incomplete: pages.some((page, index) => verified[index].accepted.size < page.rows.length),
      coverage: 'candidate_pool', source_coverage: 'captured_pages_only',
      stop_reason: displayed.length === limit ? 'target_reached' : 'captured_pool_exhausted',
      sort: sortPlan, requirements, facts, matches: checks.map(({ match }) => match),
      displayed_fund_codes: displayed.map(row => row.code),
      default_status: { criterion: defaultStatus, verification: 'upstream_query_only' },
    },
    meta: { 'fund-mcp/replayCursor': cursor },
    sourceEvidenceTruncated: true,
  }
}
