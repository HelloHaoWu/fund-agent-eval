import * as z from 'zod/v4'
import type { BenchmarkDatabase, BenchmarkFund, BenchmarkScenario } from '../data/benchmark-db.ts'
import { BenchmarkError } from '../data/benchmark-error.ts'
import type { Step, ToolName, ToolOutcome, Trace } from '../trace.ts'

const source = 'benchmark_sqlite'
const factField = z.strictObject({ field: z.string().min(1), period: z.string().min(1).optional() })
const criterion = factField.extend({
  op: z.enum(['eq', 'gt', 'gte', 'lt', 'lte']),
  unit: z.string().min(1).optional(),
  value: z.union([z.string(), z.number(), z.boolean()]),
})
type Condition = z.infer<typeof criterion> | { all: Condition[] } | { any: Condition[] }
const condition: z.ZodType<Condition> = z.lazy(() => z.union([
  criterion,
  z.strictObject({ all: z.array(condition).min(1) }),
  z.strictObject({ any: z.array(condition).min(1) }),
]))
const page = z.strictObject({
  limit: z.number().int().positive(),
  order_by: factField.extend({ direction: z.enum(['asc', 'desc']) }),
})
type FactField = z.infer<typeof factField>

function findFact(fund: BenchmarkFund, field: FactField) {
  const fact = fund.facts.find(item => item.field === field.field && item.period === (field.period ?? ''))
  if (!fact) throw new BenchmarkError('虚拟基金库缺少条件或排序字段 ' + field.field + '。')
  return fact
}

function matches(node: Condition, fund: BenchmarkFund): boolean {
  if ('all' in node) return node.all.map(child => matches(child, fund)).every(Boolean)
  if ('any' in node) return node.any.map(child => matches(child, fund)).some(Boolean)
  const fact = findFact(fund, node)
  if (fact.unit !== (node.unit ?? null)) {
    throw new BenchmarkError('虚拟基金库的条件单位与事实单位不一致。')
  }
  const value = fact.value
  const limit = node.value
  if (node.op === 'eq') {
    if (typeof value !== typeof limit) throw new BenchmarkError('虚拟基金库的等值条件类型与事实不一致。')
    return value === limit
  }
  if (typeof value !== 'number' || typeof limit !== 'number') {
    throw new BenchmarkError('虚拟基金库的阈值比较缺少有效数值。')
  }
  switch (node.op) {
    case 'gt': return value > limit
    case 'gte': return value >= limit
    case 'lt': return value < limit
    case 'lte': return value <= limit
  }
}

function scope(scenario: BenchmarkScenario) {
  return {
    source,
    mode: 'virtual_benchmark',
    case_id: scenario.case_id,
    operation: scenario.operation,
    source_coverage: scenario.coverage,
    as_of: scenario.as_of,
  }
}

function entity(fund: BenchmarkFund) {
  return { code: fund.code, name: fund.name }
}

function facts(funds: BenchmarkFund[]) {
  return funds.flatMap(fund => fund.facts.map(fact => ({
    entity: entity(fund),
    field: fact.field,
    ...(fact.period && { period: fact.period }),
    value: fact.value,
    unit: fact.unit,
    as_of: fact.as_of,
    time: { as_of: fact.as_of, ...(fact.period && { period: fact.period }) },
    status: fact.value === null ? 'missing' : 'available',
    source,
  })))
}

const fieldLabels: ReadonlyMap<string, string> = new Map([
  ['unit_nav', '单位净值'], ['fund.latest_size', '基金规模'], ['size', '基金规模'],
  ['class.second', '基金二级分类'], ['interval_return', '区间收益率'],
  ['maximum_drawdown', '最大回撤率'], ['benchmark_index', '跟踪指数'],
  ['annual_cost_pct', '年管理费和托管费合计'], ['tracking_error_1y_pct', '年化跟踪误差'],
  ['turnover_20d_million', '近20个交易日日均成交额'],
])

const tableCell = (value: string) => value.replace(/[\r\n]+/g, ' ').replaceAll('|', '\\|')

function render(
  intro: string,
  scenario: BenchmarkScenario,
  rows: ReturnType<typeof facts>,
  note?: string,
): string {
  const lines = [intro]
  if (scenario.as_of !== null) lines.push('题目统计日期：' + scenario.as_of + '。')
  if (note) lines.push(note)
  if (rows.length) {
    const table = [
      '| 基金 | 指标 | 周期 | 数值 | 单位 | 统计日期 |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows.map(fact => [
        fact.entity.name + '（' + fact.entity.code + '）',
        fieldLabels.get(fact.field) ?? fact.field, fact.period ?? '—',
        fact.value === null ? '未提供' : String(fact.value), fact.unit ?? '—', fact.as_of ?? '—',
      ].map(tableCell).join(' | ')).map(row => '| ' + row + ' |'),
    ]
    lines.push(table.join('\n'))
  }
  if (scenario.coverage !== 'complete_for_case') lines.push('结果限于本题留存的候选范围。')
  return lines.join('\n\n')
}

function runSelection(scenario: BenchmarkScenario, trace: Trace, query: Step): ToolOutcome {
  const parsed = condition.safeParse(scenario.where)
  if (!parsed.success) throw new BenchmarkError('虚拟基金库的筛选条件结构无效。')
  const firstPage = page.nullable().safeParse(scenario.firstPage)
  if (!firstPage.success) throw new BenchmarkError('虚拟基金库的首屏配置无效。')
  const where = parsed.data
  const projection = firstPage.data
  const understanding = { ...scope(scenario), where, ...(projection && { first_page: projection }) }
  trace.add('selection.compile', {
    parent: trace.execution, provenance: source, detail: { output: { where } },
  })
  const matched = scenario.funds.filter(fund => matches(where, fund))
  trace.add('selection.verify', {
    parent: query, provenance: source,
    detail: { input: { where } },
    summary: { counts: { candidates: scenario.funds.length, accepted: matched.length, rejected: scenario.funds.length - matched.length } },
  })
  const displayed = projection
    ? matched.map(fund => {
      const value = findFact(fund, projection.order_by).value
      if (typeof value !== 'number') throw new BenchmarkError('虚拟基金库的首屏排序字段缺少数值。')
      return { fund, value }
    }).sort((a, b) => (projection.order_by.direction === 'desc' ? b.value - a.value : a.value - b.value))
      .slice(0, projection.limit).map(({ fund }) => fund)
    : matched
  const resultFacts = facts(displayed)
  const evidence = {
    ...scope(scenario),
    scanned: scenario.funds.length,
    returned: displayed.length,
    unique_verified: matched.length,
    has_more: displayed.length < matched.length || scenario.coverage !== 'complete_for_case',
    ...(projection && { limit: projection.limit, sort: [projection.order_by] }),
    displayed_fund_codes: displayed.map(fund => fund.code),
    entities: displayed.map(entity),
    facts: resultFacts,
  }
  const intro = displayed.length ? '虚拟基金库筛选结果，共 ' + displayed.length + ' 只基金。'
    : '本题虚拟基金库中未找到符合条件的基金。'
  const pagination = displayed.length < matched.length ? '本题显示首屏，页外另有 ' +
    (matched.length - displayed.length) + ' 只符合条件的基金。' : undefined
  trace.add('selection.result', {
    parent: trace.execution, provenance: source,
    detail: { output: { execution: { returned: displayed.length, displayed_fund_codes: evidence.displayed_fund_codes } } },
  })
  return { text: render(intro, scenario, resultFacts, pagination), businessStatus: 'ok', understanding, evidence }
}

function runAnalysis(scenario: BenchmarkScenario, trace: Trace): ToolOutcome {
  if (scenario.operation === 'lookup' && scenario.funds.length !== 1) {
    throw new BenchmarkError('虚拟基金库的定值查询需要唯一基金。')
  }
  const entities = scenario.funds.map(entity)
  const resultFacts = facts(scenario.funds)
  const understanding = { ...scope(scenario), entities }
  const fields = [...new Set(resultFacts.map(fact => fact.field))]
  trace.add('analysis.plan', {
    parent: trace.execution, provenance: source,
    detail: { output: { entities, fields } },
  })
  trace.add('analysis.facts', {
    parent: trace.execution, provenance: source,
    summary: { counts: { facts: resultFacts.length } },
  })
  // The original comparison fixture puts its shared index in its description.
  const index = scenario.operation === 'open_analysis' && !fields.includes('benchmark_index')
    ? /^两只模拟 ETF 均跟踪(模拟[\p{L}\p{N} -]{1,32}指数)。/u.exec(scenario.fixture_description ?? '')?.[1]
    : undefined
  const analysis = {
    contract: 'analysis.v3',
    subject: scenario.operation === 'lookup' ? entities[0] : null,
    facts: resultFacts,
    ...(index && { common_index: { value: index, source: 'benchmark_fixture_description' } }),
  }
  const evidence = { ...scope(scenario), entities, returned: entities.length, analysis }
  const businessStatus = resultFacts.some(fact => fact.value === null) ? 'partial' : 'ok'
  const intro = '从虚拟基金库返回 ' + entities.length + ' 只基金的 ' + resultFacts.length + ' 项事实。'
  const text = render(intro, scenario, resultFacts, index && '两只基金均跟踪' + index + '。')
  trace.add('analysis.result', {
    parent: trace.execution, provenance: source, summary: { business_status: businessStatus },
    evidence: { execution: { analysis } },
  })
  return { text, businessStatus, understanding, evidence }
}

export function runBenchmarkTool(
  tool: ToolName, question: string, database: BenchmarkDatabase, trace: Trace,
): ToolOutcome {
  const selection = tool === 'fund_selection_data'
  trace.add(selection ? 'selection.preparation' : 'analysis.preparation', {
    parent: trace.execution, provenance: source,
    detail: { input: { question, mode: 'virtual_benchmark' } },
  })
  const query = trace.add(selection ? 'selection.query' : 'analysis.lookup', {
    parent: trace.execution, category: 'tool', provenance: source,
    detail: { input: { question }, operation: 'sqlite.fixture.read' },
  })
  let scenario: BenchmarkScenario
  try {
    scenario = database.getCase(question)
  } catch (error) {
    query.status = 'failed'
    throw error
  }
  query.evidence = { query: {
    operation: 'sqlite.fixture.read',
    input: { question },
    output: { case_id: scenario.case_id, candidates: scenario.funds.length },
  } }
  if (tool !== scenario.tool || (scenario.operation === 'selection') !== selection) {
    throw new BenchmarkError('该题不适用于当前工具。')
  }
  return selection ? runSelection(scenario, trace, query) : runAnalysis(scenario, trace)
}
