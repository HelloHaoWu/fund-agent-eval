import { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod/v4'
import { ReplayError, type Replay } from './data/replay.ts'
import type { BenchmarkDatabase } from './data/benchmark-db.ts'
import { BenchmarkError } from './data/benchmark-error.ts'
import { companyAnalysisBridge, companyAnalysisQuery, companySelectionBridge, companySelectionQuery } from './data/company-capture.ts'
import { fundHistoryQuery, fundTableSelectionQuery, type FundHistoryDatabase } from './data/fund-history.ts'
import { runBenchmarkTool } from './tools/benchmark.ts'
import { runFundAnalysis } from './tools/fund-analysis.ts'
import { runFundSelection } from './tools/fund-selection.ts'
import { DIAGNOSIS_SCHEMA, TOOL_NAMES, Trace, type DataSnapshot, type ToolName, type ToolOutcome } from './trace.ts'

export const SERVER_NAME = 'fund-mcp'
export const SERVER_VERSION = '0.1.0'

// The capture preserves the decoded question, not the original tools/list schema.
const inputSchema = z.strictObject({
  question: z.string().trim().min(1).describe('基金筛选或分析的自然语言问句'),
  context: z.null().optional().describe('离线录制中的上下文为 null'),
})
const object = z.record(z.string(), z.unknown())
const outputSchema = z.strictObject({
  schema_version: z.literal(DIAGNOSIS_SCHEMA),
  tool: z.enum(TOOL_NAMES),
  target: z.enum(['fund', 'fund_manager', 'fund_company']),
  request_id: z.string(),
  call_id: z.string(),
  span_id: z.string(),
  trace_id: z.string(),
  last_event_seq: z.number().int().positive(),
  understanding: object,
  evidence: object,
  execution: z.looseObject({
    status: z.enum(['completed', 'failed']),
    business_status: z.enum(['ok', 'partial']),
    is_error: z.boolean(),
  }),
  steps: z.array(z.looseObject({
    seq: z.number().int().positive(),
    stage: z.string(),
    step_id: z.string(),
    parent_step_id: z.string(),
    category: z.enum(['rule', 'model', 'tool']),
    status: z.enum(['completed', 'failed']),
  })),
  completeness: object,
  usage: object,
  versions: object,
  otel: object,
})

type Execute = (question: string, trace: Trace) => ToolOutcome

function executeTool(name: ToolName, snapshot: DataSnapshot, execute: (trace: Trace) => ToolOutcome) {
  const trace = new Trace(name, snapshot)
  try {
    return trace.result(execute(trace))
  } catch (error) {
    if (!(error instanceof ReplayError) && !(error instanceof BenchmarkError)) throw error
    const benchmark = snapshot === 'benchmark_sqlite'
    const unavailable = benchmark ? '当前虚拟基金库无法处理该请求。' : '当前离线录制无法重跑该请求。'
    return trace.result({
      text: unavailable + error.message,
      businessStatus: 'partial',
      understanding: {},
      evidence: { ...(benchmark && { source: snapshot }), limitations: [error.message] },
    }, { message: error.message })
  }
}

function createToolServer(
  snapshot: DataSnapshot,
  selection: Execute,
  analysis: Execute,
): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION })
  const benchmark = snapshot === 'benchmark_sqlite'
  const register = (name: ToolName, description: string, execute: Execute) => {
    server.registerTool(name, {
      description,
      inputSchema: benchmark ? inputSchema.extend({ question: z.string().min(1) }) : inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, ({ question }) => executeTool(name, snapshot, trace => execute(question, trace)))
  }

  register('fund_selection_data', benchmark ? '按虚拟基金库题目的条件筛选基金。'
    : '根据自然语言条件筛选基金，使用本地留存候选页。', selection)
  register('fund_analysis_data', benchmark ? '从虚拟基金库读取题目关联的基金事实。'
    : '按问题查询基金信息，使用本地留存事实。', analysis)
  return server
}

export function createServer(replay: Replay): McpServer {
  return createToolServer('recorded_trace',
    (question, trace) => runFundSelection(question, replay, trace),
    (question, trace) => runFundAnalysis(question, replay, trace))
}

export function createBenchmarkServer(database: BenchmarkDatabase): McpServer {
  return createToolServer('benchmark_sqlite',
    (question, trace) => runBenchmarkTool('fund_selection_data', question, database, trace),
    (question, trace) => runBenchmarkTool('fund_analysis_data', question, database, trace))
}

export function createFundHistoryServer(database: FundHistoryDatabase): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION })
  const company = database.companyCapture
  server.registerTool('fund_analysis_data', {
    description: '按基金代码、指标和起止日期查询日度记录。日期范围两端均包含；单日可填相同日期。检索条件取自 context。' + (company ? ' 查询公司留存的产品资料时，可用 context.source=company_capture，按名称或代码查披露及附表。' : ''),
    inputSchema: inputSchema.extend({ context: company ? z.union([fundHistoryQuery, companyAnalysisBridge]) : fundHistoryQuery }),
    outputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ context }) => executeTool('fund_analysis_data', 'benchmark_sqlite', trace => 'source' in context ? company!.lookup('fund', context, trace) : database.query(context, trace)))
  if (database.supportsSelection) {
    server.registerTool('fund_selection_data', {
      description: '按统计日期、基金类型和指标查询产品快照。可以同一次查询设多个 OR 分支，也可以查询分支后自行合并。' + (company ? ' 公司留存筛选样本请用 context.source=company_capture，其覆盖限留存候选。' : ''),
      inputSchema: inputSchema.extend({ context: company ? z.union([fundTableSelectionQuery, companySelectionBridge]) : fundTableSelectionQuery }),
      outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, ({ context }) => executeTool('fund_selection_data', 'benchmark_sqlite', trace => 'source' in context ? company!.select('fund', context, trace) : database.select(context, trace)))
  }
  if (company) {
    for (const [type, label, analysis, selection] of [
      ['manager', '基金经理', 'fund_manager_analysis_data', 'fund_manager_selection_data'],
      ['company', '基金公司', 'fund_company_analysis_data', 'fund_company_selection_data'],
    ] as const) {
      server.registerTool(analysis, {
        description: '按名称查询' + label + '的留存指标和附表。采集日不等于统计日期。',
        inputSchema: inputSchema.extend({ context: companyAnalysisQuery }),
        outputSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      }, ({ context }) => executeTool(analysis, 'benchmark_sqlite', trace => company.lookup(type, context, trace)))
      server.registerTool(selection, {
        description: '在公司留存样本中筛选' + label + '。范围限留存记录，支持指标条件、排序和限制条数。',
        inputSchema: inputSchema.extend({ context: companySelectionQuery }),
        outputSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      }, ({ context }) => executeTool(selection, 'benchmark_sqlite', trace => company.select(type, context, trace)))
    }
  }
  return server
}
