import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const service = fileURLToPath(import.meta.resolve('@fund-agent-eval/fund-mcp/cli'))
const historyPlugin = new URL("./conversation-history.mjs", import.meta.url).href
const recorder = fileURLToPath(new URL('./record-mcp.mjs', import.meta.url))
const serverName = 'fund-mcp'
const aliyunModel = {
  provider: 'aliyun-token-plan',
  model: 'deepseek-v4.1-flash-1017',
  base_url: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  protocol: 'openai-completions',
  max_output_tokens: 32768,
} as const
const keyVariable = 'TOPIC9_MODEL_API_KEY'
const hiddenTools = [
  'agent-instructions', 'skill-filesystem', 'upstream-skills', 'session-title-llm',
  'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search',
  'tool-skill', 'tool-web', 'tool-str-replace-editor', 'tool-workflow',
  'tool-subagent', 'tool-subagent-control', 'tool-subagent-list-agents',
  'tool-subagent-fork', 'tool-subagent-report', 'tool-agent-team',
  'tool-goal', 'tool-ralph', 'tool-todo', 'tool-plugin-manager', 'tool-plugin-market',
  'mcp-manager', 'mcp-resources',
]

export type HistoryMessage = { role: "user" | "assistant"; text: string }

export type DshOptions = {
  question: string
  history?: HistoryMessage[]
  systemInstructions: string
  mode: 'benchmark' | 'recorded' | 'judge'
  database: string
  recording?: string
  outputDirectory: string
  dshBin?: string
  timeoutMs?: number
}

type McpCall = { tool: string; arguments: unknown; result: unknown }
type DshRun = { text: string; events: unknown[]; calls: McpCall[]; sessionId?: string }
type ProcessResult = { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }

export function configuredModel(): typeof aliyunModel | null {
  const selected = process.env.TOPIC9_MODEL_PROVIDER?.trim()
  if (!selected) return null
  if (selected !== aliyunModel.provider) throw new Error(`TOPIC9_MODEL_PROVIDER 支持 ${aliyunModel.provider}`)
  return aliyunModel
}

function processOutput(command: string, args: string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<ProcessResult> {
  return new Promise((finish, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (process.platform === 'win32' || child.pid === undefined) child.kill('SIGKILL')
        else process.kill(-child.pid, 'SIGKILL')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reject(error)
      }
    }, timeoutMs)

    child.stdout.setEncoding('utf8').on('data', (data: string) => { stdout += data })
    child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data })
    child.once('error', error => {
      clearTimeout(timer)
      reject(new Error(`无法启动 DSH：${error.message}`, { cause: error }))
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      finish({ code, signal, timedOut, stdout, stderr })
    })
  })
}

const runtimeModes = new Map<string, Promise<boolean>>()

function usesJsonOutput(executable: string, cwd: string): Promise<boolean> {
  let mode = runtimeModes.get(executable)
  if (!mode) {
    const env = { ...process.env }
    delete env[keyVariable]
    mode = processOutput(executable, ['--version'], cwd, 8_000, env).then(({ stdout }) => {
      const version = stdout.trim().match(/^v?(\d+)\.(\d+)\.\d+/)
      return version !== null && (Number(version[1]) >= 1 || Number(version[2]) >= 2)
    })
    runtimeModes.set(executable, mode)
  }
  return mode
}

function overlay(options: DshOptions, jsonOutput: boolean, sessions: string, calls: string, model: ReturnType<typeof configuredModel>): string {
  const personaSetting = jsonOutput ? 'personaPrefix' : 'persona'
  const lines = [
    ...(options.systemInstructions || options.mode === 'judge' ? [
      '- id: system-prompt',
      '  config:',
      `    ${personaSetting}: ${JSON.stringify(options.systemInstructions)}`,
    ] : []),
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: ${JSON.stringify(sessions)}`,
    '    compression: none',
    '- id: tools',
    '  config:',
    '    mode: native',
    ...hiddenTools.flatMap(id => [`- id: ${id}`, '  disabled: true']),
  ]
  if (model) {
    lines.push(
      ...['llm-deepseek', 'llm-deepseek-account', 'web-search-deepseek', 'web-deepseek-api'].flatMap(id => [`- id: ${id}`, '  disabled: true']),
      '- id: agent-default-model',
      '  config:',
      `    provider: ${model.provider}`,
      `    model: ${model.model}`,
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      `      ${model.provider}:`,
      `        api: ${model.protocol}`,
      `        apiKeyEnv: ${keyVariable}`,
      `        baseURL: ${JSON.stringify(model.base_url)}`,
      '        compat:',
      '          supportsDeveloperRole: false',
      '          supportsStore: false',
      '          supportsStrictMode: false',
      '          maxTokensField: max_tokens',
      '        models:',
      `          - id: ${model.model}`,
      `            maxTokens: ${model.max_output_tokens}`,
    )
  }
  if (options.history?.length) {
    lines.push(
      '- insert:',
      '    - id: topic-nine-conversation-history',
      `      name: ${JSON.stringify(historyPlugin)}`,
      '      config:',
      `        messages: ${JSON.stringify(options.history)}`,
    )
  }
  if (options.mode !== 'judge') {
    const inputs = options.mode === 'benchmark'
      ? ['--benchmark-db', resolve(options.database)]
      : ['--replay', resolve(options.recording!)]
    const args = [recorder, calls, service, ...inputs]
    lines.push(
      '- insert:',
      '    - id: topic-nine-fund-mcp',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      `        serverName: ${JSON.stringify(serverName)}`,
      '        transport: stdio',
      `        command: ${JSON.stringify(process.execPath)}`,
      `        args: ${JSON.stringify(args)}`,
      '        failOnStartupError: true',
    )
  }
  return `${lines.join('\n')}\n`
}

async function optionalFile(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

function parseLines(raw: string, label: string): unknown[] {
  return raw.split('\n').filter(line => line.trim()).map((line, index) => {
    try { return JSON.parse(line) as unknown }
    catch { throw new Error(`${label}第 ${index + 1} 行无法解析为 JSON`) }
  })
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

async function persistedSession(directory: string): Promise<unknown[]> {
  const paths = await readdir(directory, { recursive: true })
  const logs = paths.filter(path => path.split(sep).at(-1) === 'session.jsonl')
  if (logs.length > 1) throw new Error(`DSH 为一题生成了 ${logs.length} 个会话`)
  const [log] = logs
  return log ? parseLines(await readFile(join(directory, log), 'utf8'), 'DSH 会话 ') : []
}

async function linkConfiguration(runtimeHome: string): Promise<void> {
  const configuredHome = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
  await Promise.all(['.credentials.yaml', '.env', 'settings.yaml'].map(async name => {
    const original = join(configuredHome, name)
    try {
      await access(original)
      await symlink(original, join(runtimeHome, name), 'file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }))
}

function sanitizedDiagnostics(stderr: string): string {
  return stderr.split('\n').filter(line => !line.startsWith('dsh: reasoning:')).join('\n')
    .replace(/\b(?:Bearer\s+|api[-_ ]?key\s*[=:]\s*)[^\s,;]+/gi, '[凭据已隐去]')
    .replace(/\bsk-[\w-]{12,}\b/g, '[凭据已隐去]')
}

export async function runDsh(options: DshOptions): Promise<DshRun> {
  if (!options.question.trim()) throw new Error('DSH 题目不能为空')
  if (options.history && (!Array.isArray(options.history) || options.history.some(message =>
    !message || !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string' || !message.text.trim()
  ))) throw new Error('DSH 会话历史需要使用 user 或 assistant 文本消息')
  if (options.mode === 'benchmark' && !options.database) throw new Error('缺少评测 SQLite 路径')
  if (options.mode === 'recorded' && !options.recording) throw new Error('缺少外部录制路径')
  const timeoutMs = options.timeoutMs ?? 120_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('DSH 超时必须为正整数毫秒')

  const output = resolve(options.outputDirectory)
  const bin = options.dshBin ?? 'dsh'
  const executable = !isAbsolute(bin) && bin.includes(sep) ? resolve(bin) : bin
  const model = configuredModel()
  const key = model ? process.env[keyVariable]?.trim() : undefined
  if (model && !key) throw new Error(`缺少 ${keyVariable}，请通过环境变量提供模型凭据`)
  if (options.mode !== 'judge') await access(service).catch(() => { throw new Error(`MCP 服务尚未构建：${service}`) })
  if (options.mode === 'benchmark') await access(resolve(options.database))

  const root = await mkdtemp(join(tmpdir(), 'topic9-dsh-'))
  const cwd = join(root, '工作区')
  const runtimeHome = join(root, 'DSH')
  const sessions = join(root, '会话')
  const callsPath = join(root, 'mcp.jsonl')
  const patch = join(root, 'cordis.overlay.yml')
  try {
    await Promise.all([mkdir(cwd), mkdir(runtimeHome, { mode: 0o700 }), mkdir(sessions), mkdir(output, { recursive: true })])
    const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: runtimeHome }
    if (model) {
      delete env.DEEPSEEK_API_KEY
      delete env.DEEPSEEK_BASE_URL
      delete env.OPENAI_API_KEY
    } else {
      delete env[keyVariable]
      await linkConfiguration(runtimeHome)
    }
    const redact = (text: string) => key ? text.replaceAll(key, '[凭据已隐去]') : text
    const jsonOutput = await usesJsonOutput(executable, cwd)
    await writeFile(patch, overlay(options, jsonOutput, sessions, callsPath, model), { mode: 0o600 })
    const run = await processOutput(executable, [
      '--profile', 'headless', '--patch', patch, ...(jsonOutput ? ['--json'] : []), '--', options.question,
    ], cwd, timeoutMs, env)
    const mcpRaw = redact(await optionalFile(callsPath))
    const stdout = redact(run.stdout)
    const stderr = sanitizedDiagnostics(redact(run.stderr))
    await Promise.all([
      writeFile(join(output, 'DSH-stdout.txt'), stdout, { mode: 0o600 }),
      writeFile(join(output, 'DSH-stderr.txt'), stderr, { mode: 0o600 }),
      writeFile(join(output, 'MCP调用.jsonl'), mcpRaw, { mode: 0o600 }),
    ])
    const session = await persistedSession(sessions)
    if (options.history?.length && run.code === 0) {
      const firstRequest = session.findIndex(item => object(item)?.type === 'request/context')
      const messages = (firstRequest < 0 ? [] : session.slice(0, firstRequest)).flatMap(item => {
        const event = object(item)
        const message = event?.type === 'user/message' ? object(event.data)
          : event?.type === 'assistant/message' ? object(object(event.data)?.message) : undefined
        const source = object(message?.source)?.kind
        return (source === "user" || source === "model") && Array.isArray(message?.content) ? [{ role: message.role, text: message.content
          .map(block => object(block)).filter(block => block?.type === 'text').map(block => block?.text).join('') }] : []
      })
      const expected = [...options.history, { role: 'user', text: options.question }]
      if (JSON.stringify(messages) !== JSON.stringify(expected)) throw new Error('DSH 首次请求的会话历史与题目输入不一致')
    }
    const events = session.length
      ? session.map(item => JSON.parse(redact(JSON.stringify(item))) as unknown)
      : jsonOutput ? parseLines(stdout, 'DSH 输出 ') : []
    await writeFile(join(output, 'DSH事件.jsonl'), events.map(item => `${JSON.stringify(item)}\n`).join(''), { mode: 0o600 })

    if (run.timedOut) throw new Error(`DSH 在 ${timeoutMs} 毫秒内未完成`)
    if (run.code !== 0) {
      const details = stderr.trim().split('\n').slice(-6).join('\n').slice(-1800)
      const terminal = events.map(object).findLast(event => event?.type === 'turn/end')
      const reason = object(object(terminal?.data)?.reason)?.kind
      const diagnosis = details || (typeof reason === 'string' ? reason : '')
      throw new Error(`DSH 运行失败（${run.code ?? run.signal}）${diagnosis ? `：${diagnosis}` : ''}`)
    }

    const final = jsonOutput
      ? parseLines(stdout, 'DSH 输出 ').map(object).findLast(event => event?.type === 'final' || event?.type === 'result')
      : undefined
    const text = jsonOutput ? final?.text ?? final?.result : stdout.trim()
    if (typeof text !== 'string' || !text.trim()) throw new Error('DSH 未返回最终答案')
    const header = object(events[0])
    const sessionId = final?.sessionId ?? header?.id ?? header?.sessionId
    const calls = parseLines(mcpRaw, 'MCP 记录 ') as McpCall[]
    return { text: text.trim(), events, calls, ...(typeof sessionId === 'string' && { sessionId }) }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
