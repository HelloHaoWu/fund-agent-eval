import { DatabaseSync } from 'node:sqlite'
import * as z from 'zod/v4'
import { BenchmarkError } from './benchmark-error.ts'
import type { Trace, ToolOutcome } from '../trace.ts'

export type EntityType = 'fund' | 'manager' | 'company'
type Value = number | string
type FactRow = {
  entity_id: string; code: string | null; name: string; field: string; label: string;
  period: string | null; as_of: string | null; unit: string | null; value: Value;
}

const fields = z.array(z.string().min(1)).min(1).max(12)
export const companyAnalysisQuery = z.strictObject({
  name: z.string().trim().min(1).optional().describe('实体名称或简称关键词'),
  code: z.string().min(1).optional().describe('基金代码，保留前导零'),
  fields: fields.optional().describe('按实际库字段选取指标；省略返回所选实体的可用指标'),
  period: z.string().optional().describe('可选统计周期，使用工具返回的口径标记'),
})
export const companyAnalysisBridge = companyAnalysisQuery.extend({ source: z.literal('company_capture') })
const filter = z.strictObject({
  field: z.string().min(1).describe('指标字段，例如 size（亿元）、duration（年）、cumulativeReturn12（近一年区间收益率，%）、maximumDrawdown12（近一年最大回撤，%）、class.first（一级分类，如货币基金）、sector（行业分类）、company（所属公司）、fund_count（只）、manager_count（人）、name（实体名称）'),
  op: z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'prefix']),
  value: z.union([z.number(), z.string()]),
})
export const companySelectionQuery = z.strictObject({
  fields: fields.optional().describe('需要展示且有留存记录的指标。缺失仍以缺失呈现'),
  where_any: z.array(z.array(filter).min(1).max(8)).min(1).max(8).optional()
    .describe('外层 OR、内层 AND。缺失数据不能满足比较条件。省略表示浏览留存筛选样本'),
  sort: z.strictObject({ field: z.string().min(1), direction: z.enum(['asc', 'desc']) }).optional(),
  limit: z.number().int().min(1).max(250).optional(),
})
export const companySelectionBridge = companySelectionQuery.extend({ source: z.literal('company_capture') })

const asFacts = (rows: FactRow[]) => rows.map(row => ({
  entity: { code: row.code ?? row.entity_id, name: row.name }, field: row.field, label: row.label,
  ...(row.period && { period: row.period }), as_of: row.as_of, value: row.value,
  ...(row.unit && { unit: row.unit }), source: 'company_capture_sqlite', status: 'available',
}))
const render = (value: unknown) => String(value ?? '—').replaceAll('|', '／').replaceAll('\n', ' ')
const operators = { gt: '>', gte: '>=', lt: '<', lte: '<=', eq: '=' } as const

export class CompanyCaptureDatabase {
  private readonly db: DatabaseSync

  private constructor(db: DatabaseSync) {
    this.db = db
  }

  static from(db: DatabaseSync): CompanyCaptureDatabase | undefined {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'company_resolved_observations' AND type = 'view'").get()) return
    return new CompanyCaptureDatabase(db)
  }

  lookup(type: EntityType, filters: z.infer<typeof companyAnalysisQuery>, trace?: Trace): ToolOutcome {
    const step = trace?.add('analysis.lookup', {
      parent: trace.execution, category: 'tool', provenance: 'benchmark_sqlite',
      detail: { operation: 'sqlite.company_resolved_observations.select', entity_type: type, input: filters },
    })
    const { code, name, fields, period } = filters
    if (Boolean(code) === Boolean(name)) {
      return { text: '请在基金代码和实体名称中任选一项。', businessStatus: 'partial', understanding: filters, evidence: {} }
    }
    const entities = this.db.prepare(`
      SELECT entity_id, code, name FROM company_entities
      WHERE entity_type = ? AND (${code ? 'code = ?' : 'instr(name, ?) > 0 OR entity_id IN (SELECT entity_id FROM company_entity_aliases WHERE instr(alias, ?) > 0)'})
      ORDER BY entity_id LIMIT 11
    `).all(type, ...(code ? [code] : [name!, name!]))
    if (entities.length !== 1) {
      return {
        text: entities.length ? '名称指向多个实体，请明确基金代码、全称或经理所属公司。\n' + entities.map(e => e.name).join('、') : '留存样本中没有找到该实体。',
        businessStatus: 'partial', understanding: filters, evidence: { entities },
      }
    }
    const entity = entities[0]
    const rows = this.db.prepare(`
      SELECT * FROM company_resolved_observations
      WHERE stream = 'analysis' AND entity_id = ?
        ${fields ? 'AND field IN (' + fields.map(() => '?').join(',') + ')' : ''}
        ${period ? 'AND period = ?' : ''}
      ORDER BY field, period, as_of DESC LIMIT 250
    `).all(entity.entity_id, ...(fields ?? []), ...(period ? [period] : [])) as FactRow[]
    const table = this.db.prepare(`
      SELECT r.field,r.columns_json,r.values_json,r.units_json,r.period,r.as_of,r.coverage
      FROM company_table_rows r
      WHERE r.entity_id = ? ${fields ? 'AND r.field IN (' + fields.map(() => '?').join(',') + ')' : ''}
        ${period ? 'AND r.period = ?' : ''}
      GROUP BY r.field,r.columns_json,r.values_json,r.units_json,r.period,r.as_of,r.coverage
      ORDER BY r.field,r.period,r.values_json LIMIT 100
    `).all(entity.entity_id, ...(fields ?? []), ...(period ? [period] : []))
    const facts = asFacts(rows)
    const table_rows = table.map(row => ({
      field: row.field, columns: JSON.parse(String(row.columns_json)), values: JSON.parse(String(row.values_json)),
      units: JSON.parse(String(row.units_json)), period: row.period, as_of: row.as_of, coverage: row.coverage,
    }))
    if (step) step.evidence = { query: { returned: rows.length, table_rows: table.length } }
    return {
      text: [
        `公司留存样本。实体：${entity.name}${entity.code ? `（${entity.code}）` : ''}。`,
        '| 字段 | 指标 | 周期 | 统计日期 | 值 | 单位 |',
        '| --- | --- | --- | --- | --- | --- |',
        ...rows.map(r => '| ' + [r.field, r.label, r.period, r.as_of, r.value, r.unit].map(render).join(' | ') + ' |'),
        ...table_rows.map(r => `${r.field} · ${r.columns.map(render).join(' / ')} · ${r.values.map(render).join(' / ')} · ${r.units.map(render).join(' / ')} · 统计周期：${render(r.period)} · 统计日期：${render(r.as_of)} · 覆盖：${render(r.coverage)}`),
        ...(!rows.length && !table_rows.length ? ['所选字段缺少可用记录。'] : []),
      ].join('\n'),
      businessStatus: rows.length || table_rows.length ? 'ok' : 'partial',
      understanding: filters,
      evidence: { source: 'company_capture_sqlite', operation: 'company_capture_lookup', entities,
        analysis: { facts, table_rows } },
    }
  }

  select(type: EntityType, filters: z.infer<typeof companySelectionQuery>, trace?: Trace): ToolOutcome {
    const step = trace?.add('selection.query', {
      parent: trace.execution, category: 'tool', provenance: 'benchmark_sqlite',
      detail: { operation: 'sqlite.company_selection.select', entity_type: type, input: filters },
    })
    const { fields, where_any, sort, limit = 100 } = filters
    const args: Value[] = []
    const where = where_any?.map(branch => '(' + branch.map(term => {
      if (term.field === 'name') {
        args.push(term.value)
        if (term.op === 'prefix') return 'instr(e.name, ?) = 1'
        if (term.op === 'eq') return 'e.name = ?'
        throw new BenchmarkError('名称仅支持前缀和等值匹配。')
      }
      args.push(term.field, term.value)
      return `EXISTS (SELECT 1 FROM company_resolved_observations o WHERE o.entity_id=e.entity_id
        AND o.stream='selection' AND o.field=? AND ${term.op === 'prefix' ? 'instr(o.value, ?) = 1' : `typeof(o.value) IN (${typeof term.value === 'string' ? "'text'" : "'integer','real'"}) AND o.value ${operators[term.op]} ?`})`
    }).join(' AND ') + ')').join(' OR ')
    const sortColumn = sort
      ? "(SELECT value FROM company_resolved_observations s WHERE s.entity_id=e.entity_id AND s.stream='selection' AND s.field=? LIMIT 1)"
      : 'NULL'
    const entities = this.db.prepare(`
      SELECT e.entity_id,e.code,e.name,${sortColumn} AS sort_value FROM company_entities e
      WHERE e.entity_type = ? AND EXISTS (SELECT 1 FROM company_selection_members m WHERE m.entity_id=e.entity_id)
      ${where ? 'AND (' + where + ')' : ''}
      ${sort ? 'AND sort_value IS NOT NULL' : ''}
      ORDER BY ${sort ? 'sort_value ' + (sort.direction === 'desc' ? 'DESC' : 'ASC') + ',' : ''} e.entity_id LIMIT ?
    `).all(...(sort ? [sort.field] : []), type, ...args, limit + 1)
    const shown = entities.slice(0, limit)
    const displayFields = [...new Set([...(fields ?? []), ...(where_any?.flatMap(branch => branch.map(term => term.field)) ?? []), ...(sort ? [sort.field] : [])])]
    const query = this.db.prepare(`
      SELECT * FROM company_resolved_observations WHERE stream='selection' AND entity_id=?
      ${displayFields.length ? 'AND field IN (' + displayFields.map(() => '?').join(',') + ')' : ''} ORDER BY field, period
    `)
    const facts = asFacts(shown.flatMap(e => query.all(e.entity_id, ...displayFields)) as FactRow[])
    if (step) step.evidence = { query: { returned: shown.length } }
    return {
      text: [
        `公司留存筛选样本：${shown.length} 个匹配${entities.length > limit ? '（还有后续匹配）' : ''}。覆盖截至采集日的留存候选，市场覆盖未知。`,
        '| 名称 | 代码 | 留存指标 |',
        '| --- | --- | --- |',
        ...shown.map(e => `| ${render(e.name)} | ${render(e.code)} | ${facts.filter(f => f.entity.code === (e.code ?? e.entity_id)).map(f =>
          `${render(f.label)} [${render(f.field)}] ${render(f.value)}${render(f.unit ?? '')}`).join('，')} |`),
      ].join('\n'),
      businessStatus: 'ok', understanding: filters,
      evidence: { source: 'company_capture_sqlite', operation: 'company_capture_selection', rows: shown, facts,
        coverage: 'captured_only', has_more: entities.length > limit },
    }
  }
}
