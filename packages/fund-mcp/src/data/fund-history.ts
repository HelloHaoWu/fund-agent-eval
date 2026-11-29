import { DatabaseSync, type StatementSync } from 'node:sqlite'
import * as z from 'zod/v4'
import { CompanyCaptureDatabase } from './company-capture.ts'
import { BenchmarkError } from './benchmark-error.ts'
import type { ToolOutcome, Trace } from '../trace.ts'

export const FUND_HISTORY_DATABASE = 0x46394831
export const fundHistorySeries = [
  { id: 'unit_nav', label: '单位净值', unit: '元/份', origin: '冻结公开净值快照' },
  { id: 'accumulated_nav', label: '累计净值', unit: '元/份', origin: '题内合成干扰数据' },
  { id: 'close_price', label: '场内收盘价', unit: '元/份', origin: '题内合成干扰数据' },
  { id: 'daily_growth_pct', label: '日增长率', unit: '%', origin: '冻结公开净值快照' },
] as const

export const fundHistoryQuery = z.strictObject({
  fund_code: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/).optional().describe('基金或样本产品代码，保留前导零；与 fund_name 二选一'),
  fund_name: z.string().trim().min(1).optional().describe('基金名称关键词；与 fund_code 二选一'),
  series: z.string().regex(/^[a-z][a-z0-9_.]*$/).optional().describe(
    fundHistorySeries.map(({ id, label, unit }) => `${id}：${label}（${unit}）`).join('；') +
    '。省略时读取所选产品在日期范围内的全部可用指标及披露字段。',
  ),
  start_date: z.iso.date().optional().describe('起始日期（含）；省略表示不限下界'),
  end_date: z.iso.date().optional().describe('结束日期（含）；省略表示不限上界'),
})

export const fundTableSelectionQuery = z.strictObject({
  as_of: z.iso.date().describe('按此统计日期的产品分类和指标快照筛选'),
  fund_type: z.string().optional().describe('基金分类，例如纯债型、混合型'),
  fund_codes: z.array(z.string().min(1)).min(1).max(100).optional().describe('限定题目所指的候选产品；省略表示该快照中所有候选'),
  where_any: z.array(z.array(z.strictObject({
    series: z.string().regex(/^[a-z][a-z0-9_.]*$/).describe('指标，例如 size_100m、return_1w_pct、return_1m_pct、return_3m_pct、return_1y_pct、max_drawdown_1y_pct；收益率和回撤用百分数，规模用亿元'),
    op: z.enum(['eq', 'gt', 'gte', 'lt', 'lte']),
    value: z.number(),
  })).min(1).max(8)).min(1).max(8).optional().describe('可选指标条件；外层 OR，内层 AND。省略时可读取候选指标后自行筛选'),
  any: z.array(z.strictObject({
    min_size_100m: z.number().nonnegative().optional().describe('基金规模下限，单位亿元，含等于'),
    max_drawdown_1y_lt_pct: z.number().nonnegative().optional().describe('近一年最大回撤严格小于此值，5 表示 5%'),
  })).min(1).max(8).optional().describe('各分支取 OR，每个分支中的指标限制取 AND。省略则返回同日全部候选'),
})

const observation = z.object({
  name: z.string(),
  label: z.string(),
  unit: z.string(),
  series: z.string(),
  data_origin: z.string(),
  reported_as_of: z.string().nullable(),
  observation_date: z.iso.date(),
  value: z.union([z.number(), z.string()]),
})
const maxRows = 250

export class FundHistoryDatabase {
  private readonly db: DatabaseSync
  private readonly observations: StatementSync

  private constructor(db: DatabaseSync, observations: StatementSync) {
    this.db = db
    this.observations = observations
  }

  static openIfSupported(path: string): FundHistoryDatabase | undefined {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      if (db.prepare('PRAGMA application_id').get()?.application_id !== FUND_HISTORY_DATABASE) {
        db.close()
        return
      }
      const hasOrigins = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fund_observation_origins'").get())
      const observations = db.prepare(`
        SELECT p.fund_code, p.name, s.label, s.unit,
          ${hasOrigins ? 'COALESCE(h.data_origin,s.data_origin)' : 's.data_origin'} AS data_origin,
          ${hasOrigins ? 'h.reported_as_of' : 'o.observation_date'} AS reported_as_of, o.series, o.observation_date, o.value
        FROM fund_observations o
        JOIN fund_products p USING (fund_code)
        JOIN fund_series s USING (series)
        ${hasOrigins ? 'LEFT JOIN fund_observation_origins h USING (fund_code, series, observation_date)' : ''}
        WHERE o.fund_code = ? AND (? IS NULL OR o.series = ?) AND o.observation_date BETWEEN ? AND ?
        ORDER BY o.observation_date, o.series
        LIMIT ?`)
      return new FundHistoryDatabase(db, observations)
    } catch (error) {
      db.close()
      throw error
    }
  }

  get companyCapture(): CompanyCaptureDatabase | undefined {
    return CompanyCaptureDatabase.from(this.db)
  }

  get supportsSelection(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'fund_classifications' AND type = 'table'").get())
  }

  query(filters: z.infer<typeof fundHistoryQuery>, trace: Trace): ToolOutcome {
    const { series, start_date, end_date } = filters
    const operation = 'sqlite.fund_observations.select'
    const step = trace.add('analysis.lookup', {
      parent: trace.execution,
      category: 'tool',
      provenance: 'benchmark_sqlite',
      detail: { operation, input: filters },
    })
    try {
      if (Boolean(filters.fund_code) === Boolean(filters.fund_name)) {
        throw new BenchmarkError('请在基金代码和基金名称关键词中任选一项。')
      }
      const names = filters.fund_name ? this.db.prepare(
        "SELECT fund_code FROM fund_products WHERE instr(name, ?) > 0 ORDER BY fund_code LIMIT 2",
      ).all(filters.fund_name) : []
      if (names.length > 1) throw new BenchmarkError('名称关键词匹配多只基金，请缩小范围或使用代码。')
      const fund_code = filters.fund_code ?? names[0]?.fund_code as string | undefined
      if (start_date && end_date && start_date > end_date) throw new BenchmarkError('开始日期必须早于或等于结束日期。')
      const rows = fund_code ? this.observations.all(fund_code, series ?? null, series ?? null,
        start_date ?? '0000-01-01', end_date ?? '9999-12-31', maxRows + 1).map(row => observation.parse(row)) : []
      if (rows.length > maxRows) throw new BenchmarkError('日期范围返回超过 250 条记录，请缩小查询范围。')
      const first = rows[0]
      step.evidence = { query: { operation, input: filters, output: { returned: rows.length } } }
      const entities = first ? [{ code: fund_code!, name: first.name }] : []
      const facts = rows.map(row => ({
        entity: { code: fund_code, name: row.name },
        field: row.series,
        period: row.observation_date,
        as_of: row.observation_date,
        value: row.value,
        unit: row.unit,
        status: 'available',
        source: row.data_origin,
        reported_as_of: row.reported_as_of,
      }))
      const text = first ? (series ? [
        `${first.name}（${fund_code}）的${first.label}，共 ${rows.length} 条，来源：${first.data_origin}。`,
        '| 日期 | 数值 | 单位 |',
        '| --- | ---: | --- |',
        ...rows.map(row => `| ${row.observation_date} | ${row.value} | ${row.unit} |`),
      ] : [
        `${first.name}（${fund_code}）的观测或披露共 ${rows.length} 条。`,
        '| 日期 | 指标 | 数值 | 单位 | 来源 |',
        '| --- | --- | --- | --- | --- |',
        ...rows.map(row => `| ${row.observation_date} | ${row.label} [${row.series}] | ${String(row.value).replaceAll('|', '／')} | ${row.unit} | ${row.data_origin} |`),
      ]).join('\n') : '所选基金、指标及日期范围内没有记录。'
      return {
        text,
        businessStatus: first ? 'ok' : 'partial',
        understanding: filters,
        evidence: {
          source: 'benchmark_sqlite',
          operation: 'fund_history',
          returned: rows.length,
          entities,
          analysis: { contract: 'analysis.v3', subject: entities[0] ?? null, facts },
        },
      }
    } catch (error) {
      step.status = 'failed'
      throw error
    }
  }

  select(filters: z.infer<typeof fundTableSelectionQuery>, trace: Trace): ToolOutcome {
    const operation = 'sqlite.fund_snapshot.select'
    const step = trace.add('selection.query', {
      parent: trace.execution, category: 'tool', provenance: 'benchmark_sqlite', detail: { operation, input: filters },
    })
    const predicates: string[] = []
    const args: Array<string | number> = [filters.as_of]
    if (filters.fund_type !== undefined) {
      predicates.push('c.fund_type = ?')
      args.push(filters.fund_type)
    }
    if (filters.fund_codes) {
      predicates.push('p.fund_code IN (' + filters.fund_codes.map(() => '?').join(',') + ')')
      args.push(...filters.fund_codes)
    }
    if (filters.where_any) {
      const operators = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' } as const
      const branches = filters.where_any.map(branch => branch.map(term => {
        args.push(term.series, term.value)
        return `EXISTS (SELECT 1 FROM fund_observations f WHERE f.fund_code=p.fund_code
          AND f.observation_date=c.observation_date AND f.series=? AND typeof(f.value) IN ('integer','real')
          AND f.value ${operators[term.op]} ?)`
      }).join(' AND '))
      predicates.push('(' + branches.map(branch => '(' + branch + ')').join(' OR ') + ')')
    }
    if (filters.any) {
      const branches = filters.any.map(branch => {
        const terms: string[] = []
        if (branch.min_size_100m !== undefined) {
          terms.push('size.value >= ?')
          args.push(branch.min_size_100m)
        }
        if (branch.max_drawdown_1y_lt_pct !== undefined) {
          terms.push('risk.value < ?')
          args.push(branch.max_drawdown_1y_lt_pct)
        }
        return terms.length ? '(' + terms.join(' AND ') + ')' : '1'
      })
      predicates.push('(' + branches.join(' OR ') + ')')
    }
    const ordered = this.db.prepare(`
      SELECT p.fund_code, p.name, c.fund_type, c.observation_date AS as_of,
        size.value AS size_100m, risk.value AS max_drawdown_1y_pct
      FROM fund_classifications c JOIN fund_products p USING(fund_code)
      LEFT JOIN fund_observations size ON size.fund_code=c.fund_code
        AND size.observation_date=c.observation_date AND size.series='size_100m'
      LEFT JOIN fund_observations risk ON risk.fund_code=c.fund_code
        AND risk.observation_date=c.observation_date AND risk.series='max_drawdown_1y_pct'
      WHERE c.observation_date = ? ${predicates.map(term => ' AND ' + term).join('')}
      ORDER BY p.fund_code LIMIT ${maxRows + 1}
    `).all(...args)
    if (ordered.length > maxRows) {
      step.status = 'failed'
      throw new BenchmarkError('候选超过 250 只，请缩小范围。')
    }
    step.evidence = { query: { operation, input: filters, output: { returned: ordered.length } } }
    const hasOrigins = Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fund_observation_origins'").get())
    const observations = this.db.prepare(`
      SELECT o.series, o.value, s.unit, s.label, ${hasOrigins ? 'h.reported_as_of' : 'o.observation_date'} AS reported_as_of,
        ${hasOrigins ? 'COALESCE(h.data_origin,s.data_origin)' : 's.data_origin'} AS data_origin
      FROM fund_observations o JOIN fund_series s USING(series)
      ${hasOrigins ? 'LEFT JOIN fund_observation_origins h USING (fund_code, series, observation_date)' : ''}
      WHERE o.fund_code=? AND o.observation_date=? ORDER BY o.series`)
    const facts = ordered.flatMap(row => observations.all(row.fund_code, filters.as_of).map(fact => ({
      entity: { code: row.fund_code, name: row.name }, field: fact.series, as_of: filters.as_of,
      period: filters.as_of, unit: fact.unit, value: fact.value, label: fact.label,
      reported_as_of: fact.reported_as_of, source: fact.data_origin,
    })))
    return {
      text: [
        `SQLite 同日产品快照返回 ${ordered.length} 只基金。`,
        '| 代码 | 基金 | 类型 | 日期 | 规模(亿元) | 近一年最大回撤(%) |',
        '| --- | --- | --- | --- | ---: | ---: |',
        ...ordered.map(r => `| ${r.fund_code} | ${r.name} | ${r.fund_type} | ${r.as_of} | ${r.size_100m ?? '缺失'} | ${r.max_drawdown_1y_pct ?? '缺失'} |`),
        ...facts.filter(fact => fact.field !== 'size_100m' && fact.field !== 'max_drawdown_1y_pct')
          .map(fact => `${fact.entity.code} · ${fact.label} [${fact.field}] · ${fact.value} ${fact.unit}`),
        ...(facts.some(fact => String(fact.source).includes('MCP 留存')) ? [
          '覆盖范围限公司 MCP 已留存的候选记录。',
          ...facts.map(fact => `${fact.entity.code} · ${fact.label} · 来源统计日期 ${fact.reported_as_of ?? '未留存'}`),
        ] : []),
      ].join('\n'),
      businessStatus: 'ok',
      understanding: filters,
      evidence: { source: 'benchmark_sqlite', operation: 'fund_selection_tables', returned: ordered.length, rows: ordered,
        analysis: { facts } },
    }
  }

  close(): void {
    this.db.close()
  }
}
