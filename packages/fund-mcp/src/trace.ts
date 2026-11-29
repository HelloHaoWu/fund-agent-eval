import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'

export interface ToolOutcome {
  text: string
  businessStatus: 'ok' | 'partial'
  understanding: Record<string, unknown>
  evidence: Record<string, unknown>
  meta?: Record<string, unknown>
  sourceEvidenceTruncated?: boolean
  sourceRawTruncated?: boolean
}

interface StepOptions {
  parent?: Step
  category?: 'rule' | 'model' | 'tool'
  summary?: Record<string, unknown>
  detail?: Record<string, unknown>
  evidence?: Record<string, unknown>
  raw_call?: Record<string, unknown>
  provenance?: string
}

export interface Step extends Omit<StepOptions, 'parent'> {
  step_id: string
  parent_step_id: string
  seq: number
  stage: string
  status: 'completed' | 'failed'
  category: NonNullable<StepOptions['category']>
  started_at: string
  finished_at: string
  offset_ms: number
  duration_ms: number
}

export const DIAGNOSIS_SCHEMA = 'mcp.diagnosis.v2'
export const TOOL_NAMES = ['fund_selection_data', 'fund_analysis_data', 'fund_manager_selection_data',
  'fund_manager_analysis_data', 'fund_company_selection_data', 'fund_company_analysis_data'] as const
export type ToolName = typeof TOOL_NAMES[number]
export type DataSnapshot = 'recorded_trace' | 'benchmark_sqlite'

const newId = (bytes: number) => randomBytes(bytes).toString('hex')
const counted = (value: number) => ({ value, known: true })
const unavailable = { value: null, known: false }

export class Trace {
  readonly execution: Step
  private readonly steps: Step[] = []
  private readonly startedAt = new Date().toISOString()
  private readonly clockStart = performance.now()
  private readonly traceId = newId(16)
  private readonly call = this.add('tool.call')

  constructor(
    private readonly tool: ToolName,
    private readonly dataSnapshot: DataSnapshot = 'recorded_trace',
  ) {
    this.execution = this.add('tool.execute', { parent: this.call })
  }

  add(stage: string, { parent, ...options }: StepOptions = {}): Step {
    const timestamp = new Date().toISOString()
    const step: Step = {
      ...options,
      seq: this.steps.length + 1,
      stage,
      step_id: newId(8),
      parent_step_id: parent?.step_id ?? '',
      category: options.category ?? 'rule',
      status: 'completed',
      started_at: timestamp,
      finished_at: timestamp,
      offset_ms: performance.now() - this.clockStart,
      duration_ms: 0,
    }
    this.steps.push(step)
    return step
  }

  result(outcome: ToolOutcome, error?: { message: string }) {
    const finishedAt = new Date().toISOString()
    const duration = performance.now() - this.clockStart
    const status = error ? 'failed' : 'completed'
    const target = this.tool.startsWith('fund_manager_') ? 'fund_manager'
      : this.tool.startsWith('fund_company_') ? 'fund_company' : 'fund'
    for (const step of [this.call, this.execution]) {
      step.status = status
      step.finished_at = finishedAt
      step.duration_ms = Math.max(0, duration - step.offset_ms)
      step.summary = {
        target, tool_name: this.tool, outcome: status, business_status: outcome.businessStatus,
      }
    }
    const completeness = {
      trace_complete: true,
      terminal_observed: true,
      diagnosis_status: outcome.sourceEvidenceTruncated || outcome.sourceRawTruncated || error ? 'partial' : 'available',
      missing: [],
      omitted_steps: 0,
      dropped_events: 0,
      unconfirmed_events: 0,
      evidence_truncated: outcome.sourceEvidenceTruncated ?? false,
      raw_truncated: outcome.sourceRawTruncated ?? false,
    }
    return {
      content: [{ type: 'text' as const, text: outcome.text }],
      ...(error && { isError: true }),
      ...(outcome.meta && { _meta: outcome.meta }),
      structuredContent: {
        schema_version: DIAGNOSIS_SCHEMA,
        tool: this.tool,
        target,
        request_id: newId(16),
        call_id: this.call.step_id,
        span_id: this.execution.step_id,
        trace_id: this.traceId,
        last_event_seq: this.steps.length,
        understanding: outcome.understanding,
        evidence: outcome.evidence,
        execution: {
          status,
          business_status: outcome.businessStatus,
          is_error: Boolean(error),
          failure_origin: error ? (this.dataSnapshot === 'benchmark_sqlite' ? 'benchmark' : 'replay') : null,
          reason_code: error ? (this.dataSnapshot === 'benchmark_sqlite' ? 'benchmark_unavailable' : 'replay_unavailable') : null,
          retryable: error ? false : null,
          started_at: this.startedAt,
          finished_at: finishedAt,
          duration_ms: duration,
        },
        steps: this.steps,
        completeness,
        usage: {
          tool_calls: counted(this.steps.filter(step => step.category === 'tool' && step.stage !== 'data.http').length),
          model_calls: counted(this.steps.filter(step => step.stage === 'model.call').length),
          medium_calls: counted(0),
          http_attempts: counted(this.steps.filter(step => step.stage === 'data.http').length),
          prompt_tokens: unavailable,
          output_tokens: unavailable,
          total_tokens: unavailable,
          complete: false,
        },
        versions: {
          catalog: 'unknown', contract: 'unknown', data_snapshot: this.dataSnapshot,
          source_revision: 'unknown', workspace_state: 'unknown',
        },
        otel: {
          traces: [], logs: [], payloads: [], outer_span_id: this.call.step_id,
          completeness: { exported: false },
        },
      },
    }
  }
}
