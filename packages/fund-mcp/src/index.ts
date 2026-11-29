import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { Replay } from './data/replay.ts'
import { createBenchmarkServer, createFundHistoryServer, createServer } from './server.ts'

const [pathOrMode, databasePath, ...extraArgs] = process.argv.slice(2)
if (pathOrMode === '--benchmark-db') {
  if (!databasePath || extraArgs.length) {
    throw new Error('用法：node dist/index.js --benchmark-db <sqlite 文件>')
  }
  const { FundHistoryDatabase } = await import('./data/fund-history.ts')
  const history = FundHistoryDatabase.openIfSupported(databasePath)
  if (history) {
    process.once('exit', () => history.close())
    serveStdio(() => createFundHistoryServer(history))
  } else {
    const { BenchmarkDatabase } = await import('./data/benchmark-db.ts')
    const database = new BenchmarkDatabase(databasePath)
    serveStdio(() => createBenchmarkServer(database))
  }
} else if (pathOrMode === '--replay' && databasePath && !extraArgs.length) {
  const replay = new Replay(databasePath)
  serveStdio(() => createServer(replay))
} else {
  throw new Error('Usage: fund-mcp --benchmark-db <sqlite> | --replay <external recording.json>')
}
