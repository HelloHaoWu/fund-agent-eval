import { DatabaseSync, type StatementSync } from 'node:sqlite'
import * as z from 'zod/v4'
import { BenchmarkError } from './benchmark-error.ts'

const identity = z.string().min(1)
const date = z.string().nullable()
const scenarioRow = z.object({
  case_id: identity,
  operation: z.enum(['selection', 'lookup', 'open_analysis']),
  tool: z.enum(['fund_selection_data', 'fund_analysis_data']),
  scenario_as_of: date,
  coverage: z.enum(['complete_for_case', 'captured_only', 'unknown']),
  where_json: z.string().nullable(),
  first_page_json: z.string().nullable(),
  fixture_description: z.string().nullable(),
})
const factRow = z.object({
  fund_id: identity,
  name: identity,
  field: identity,
  period: z.string(),
  unit: identity.nullable(),
  value_json: z.string(),
  fact_as_of: date,
})
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()])

export type BenchmarkFact = {
  field: string
  period: string
  unit: string | null
  value: z.infer<typeof scalar>
  as_of: string | null
}
export type BenchmarkFund = { code: string; name: string; facts: BenchmarkFact[] }
export type BenchmarkScenario = Omit<z.infer<typeof scenarioRow>,
  'where_json' | 'first_page_json' | 'scenario_as_of'> & {
    as_of: string | null
    where: unknown
    firstPage: unknown
    funds: BenchmarkFund[]
  }

function parse<S extends z.ZodType>(schema: S, input: unknown, label: string): z.output<S> {
  const result = schema.safeParse(input)
  if (!result.success) throw new BenchmarkError(label)
  return result.data
}

function json(text: string | null, field: string): unknown {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    throw new BenchmarkError('虚拟基金库无法解码 ' + field + '。')
  }
}

export class BenchmarkDatabase {
  readonly #db: DatabaseSync
  readonly #readQuestion: StatementSync

  constructor(path: string) {
    this.#db = new DatabaseSync(path, { readOnly: true })
    try {
      this.#readQuestion = this.#db.prepare(`
        SELECT s.case_id, s.operation, s.tool, s.as_of AS scenario_as_of, s.coverage,
          s.where_json, s.first_page_json, s.fixture_description,
          f.fund_id, f.name, ff.field, ff.period, ff.unit, ff.value_json, ff.as_of AS fact_as_of
        FROM scenarios s
        LEFT JOIN funds f ON f.case_id = s.case_id
        LEFT JOIN fund_facts ff ON ff.case_id = f.case_id AND ff.fund_id = f.fund_id
        WHERE s.question COLLATE BINARY = ?
        ORDER BY f.ordinal, ff.field, ff.period`)
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  getCase(question: string): BenchmarkScenario {
    let rows: ReturnType<StatementSync['all']>
    try {
      rows = this.#readQuestion.all(question)
    } catch {
      throw new BenchmarkError('虚拟基金库暂时无法读取。')
    }
    if (!rows.length) throw new BenchmarkError('虚拟基金库未收录该问题。')
    const { scenario_as_of, where_json, first_page_json, ...scenario } =
      parse(scenarioRow, rows[0], '虚拟基金库的场景字段无效。')
    const funds = new Map<string, BenchmarkFund>()
    for (const row of rows) {
      const fact = parse(factRow, row, '虚拟基金库缺少有效的基金或事实字段。')
      let fund = funds.get(fact.fund_id)
      if (!fund) {
        fund = { code: fact.fund_id, name: fact.name, facts: [] }
        funds.set(fund.code, fund)
      }
      fund.facts.push({
        field: fact.field,
        period: fact.period,
        unit: fact.unit,
        value: parse(scalar, json(fact.value_json, 'value_json'), '虚拟基金库的事实值不是有效标量。'),
        as_of: fact.fact_as_of,
      })
    }
    return {
      ...scenario,
      as_of: scenario_as_of,
      where: json(where_json, 'where_json'),
      firstPage: json(first_page_json, 'first_page_json'),
      funds: [...funds.values()],
    }
  }

  close(): void {
    this.#db.close()
  }
}
