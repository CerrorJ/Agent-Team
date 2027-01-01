import { resolve } from 'node:path'
import { z } from 'zod'
import { initializeAgy } from './agy-session.js'
import { readBoundedLines } from './bounded-lines.js'
import { isRecord, JsonRpcClient } from './json-rpc-client.js'
import type { ListNativeCliSessionsOptions } from './native-sessions.js'
import { terminateCli } from './process-stop.js'
import { spawnCli } from './spawn-cli.js'
import type { CliSessionSummary } from './types.js'

const session = z.object({
  sessionId: z.string().uuid(),
  cwd: z.string(),
  title: z.string().nullish(),
  updatedAt: z.string().datetime({ offset: true }),
})

/** 即使服务端忽略 cwd 过滤，也不能把另一项目的会话标题带进当前话题。 */
export const agyHistoryPage = (
  value: unknown,
  cwd: string,
): CliSessionSummary[] => {
  if (!isRecord(value) || !Array.isArray(value.sessions))
    throw new Error('会话列表无效')
  return value.sessions.flatMap((entry) => {
    const parsed = session.safeParse(entry)
    if (!parsed.success || resolve(parsed.data.cwd) !== resolve(cwd)) return []
    const { sessionId, title, updatedAt } = parsed.data
    return [
      {
        id: sessionId,
        title: title?.trim().slice(0, 120) || '未命名会话',
        updatedAt: new Date(updatedAt).toISOString(),
      },
    ]
  })
}

const readHistory = async (
  rpc: JsonRpcClient,
  { cwd, limit = 8 }: ListNativeCliSessionsOptions,
) => {
  const { session: capabilities } = await initializeAgy(rpc)
  if (!isRecord(capabilities.list)) throw new Error('不支持会话列表')
  const items: CliSessionSummary[] = []
  let cursor: string | undefined
  do {
    const page = await rpc.request('session/list', { cwd, cursor })
    items.push(...agyHistoryPage(page, cwd))
    cursor =
      isRecord(page) && typeof page.nextCursor === 'string'
        ? page.nextCursor
        : undefined
  } while (cursor && items.length < limit)
  return items.slice(0, limit)
}

export const listAgySessions = async (
  options: ListNativeCliSessionsOptions,
) => {
  const child = spawnCli(
    options.adapter.command,
    ['acp', '--disable-telemetry'],
    { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] },
  )

  const rpc = new JsonRpcClient({
    jsonrpc: '2.0',
    write: (line) => child.stdin.write(line + '\n'),
    notified: () => undefined,
    requested: () => undefined,
  })

  const stop = () => rpc.close()
  child.once('error', stop)
  child.once('close', stop)
  child.stdin.on('error', stop)
  child.stderr.resume()
  readBoundedLines({
    stream: child.stdout,
    onLine: (line) => rpc.receive(line),
    onOverflow: stop,
  })
  const timer = setTimeout(stop, 15_000)
  try {
    return await readHistory(rpc, options)
  } catch {
    throw new Error('无法读取 Antigravity 会话，请检查本机版本和登录状态')
  } finally {
    clearTimeout(timer)
    rpc.close()
    if (child.pid && child.exitCode === null && child.signalCode === null)
      await terminateCli(child)
  }
}
