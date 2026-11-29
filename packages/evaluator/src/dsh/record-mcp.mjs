import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const [recordPath, server, ...args] = process.argv.slice(2)
if (!recordPath || !server) throw new Error('用法：记录MCP代理.mjs <记录文件> <MCP入口> [MCP参数...]')

const child = spawn(process.execPath, [server, ...args], {
  env: { PATH: process.env.PATH },
  stdio: ['pipe', 'pipe', 'inherit'],
})
const inFlight = new Map()

// Forward the original byte streams. The observers only read complete JSON-RPC
// lines and never rewrite either the request or the response.
function observe(stream, handler) {
  const decoder = new StringDecoder('utf8')
  let remaining = ''
  stream.on('data', chunk => {
    const lines = `${remaining}${decoder.write(chunk)}`.split('\n')
    remaining = lines.pop()
    for (const line of lines) {
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (message && typeof message === 'object') handler(message)
    }
  })
}

const record = entry => appendFileSync(recordPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 })

observe(process.stdin, message => {
  if (message.method !== 'tools/call' || message.id == null || typeof message.params?.name !== 'string') return
  inFlight.set(message.id, { tool: message.params.name, arguments: message.params.arguments ?? null })
})

observe(child.stdout, message => {
  const call = inFlight.get(message.id)
  if (!call || (!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error'))) return
  const result = Object.hasOwn(message, 'result') ? message.result : { error: message.error }
  record({ ...call, result })
  inFlight.delete(message.id)
})

process.stdin.pipe(child.stdin)
child.stdout.pipe(process.stdout)
child.stdin.on('error', error => {
  if (error.code !== 'EPIPE') throw error
})

child.on('error', error => {
  process.stderr.write(`MCP 服务启动失败：${error.message}\n`)
  process.exitCode = 1
  process.stdin.destroy()
})

child.on('close', (code, signal) => {
  for (const call of inFlight.values()) record({ ...call, result: { transportError: 'MCP 服务未返回' } })
  process.exitCode = code ?? (signal ? 1 : process.exitCode ?? 0)
  process.stdin.destroy()
})

for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  child.kill(signal)
  process.stdin.destroy()
})
