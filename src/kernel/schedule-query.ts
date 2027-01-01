import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { once } from 'node:events'
import { recordToolLoad } from './execution-observations.js'
import { SCHEDULE_TOOL } from '../domain/run-tools.js'
import { runSchema, type Run } from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { querySchema } from './schedule-query-client.js'
import { scheduleQueryText } from './schedule-requests.js'

interface Context {
  store: WorkspaceStore
  run: Run
  segmentId: string
  signal: AbortSignal
}

const read = (context: Context, text: string) => {
  const { store, run, signal, segmentId } = context
  const active = store.get('runs', run.id, runSchema)
  if (
    signal.aborted ||
    active.status !== 'running' ||
    active.processState !== 'active' ||
    active.projectId !== run.projectId
  )
    return

  const segment = store.database
    .prepare(
      'SELECT id FROM execution_segments WHERE run_id=? AND ended_at IS NULL',
    )
    .get(run.id)

  if (segment?.id !== segmentId) return
  return handle(context, text, active)
}

const handle = ({ store, run }: Context, text: string, active: Run) => {
  const timing = /^ready (\d{1,7})\n$/.exec(text)
  if (timing) {
    recordToolLoad(store, run.id, Number(timing[1]))
    return 'ok'
  }
  if (!active.appTools?.includes(SCHEDULE_TOOL)) return
  const query = querySchema.parse(JSON.parse(text))
  const result = scheduleQueryText(store, active, query)
  return result.length > 16000
    ? result.slice(0, 15960) + '\n…（摘要已截断）'
    : result
}

const serve = (
  socket: Socket,
  answer: (text: string) => string | undefined,
) => {
  socket.on('error', () => socket.destroy())
  socket.setTimeout(3000, () => socket.destroy())
  socket.setEncoding('utf8')
  let buffer = ''

  const receive = (data: string) => {
    buffer += data
    if (buffer.length > 1024) return socket.destroy()
    if (!buffer.includes('\n')) return
    socket.off('data', receive)
    try {
      const result = answer(buffer)
      if (!result) return socket.destroy()
      socket.end(result + '\n')
    } catch {
      socket.destroy()
    }
  }

  socket.on('data', receive)
}

// 仅当前执行段的受信工具获得随机管道地址。Unix 使用私有目录；Windows 不使用 TCP。
export const openScheduleQuery = async (context: Context) => {
  const directory =
    process.platform === 'win32' ? '' : mkdtempSync('/tmp/at-query-')

  const endpoint = directory
    ? directory + '/' + randomUUID()
    : '\\\\.\\pipe\\agent-team-' + randomUUID()

  const key = randomUUID()
  const clients = new Set<Socket>()
  let remaining = 40
  let timingPending = true
  let closed = false

  const server = createServer((socket) => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    serve(socket, (text) => {
      if (closed || !text.startsWith(key + ' ')) return
      const body = text.slice(key.length + 1)
      if (body.startsWith('ready ')) {
        if (!timingPending) return
        timingPending = false
      } else if (remaining-- <= 0) return
      return read(context, body)
    })
  })

  server.maxConnections = 4

  const close = () => {
    if (closed) return
    closed = true
    context.signal.removeEventListener('abort', close)
    for (const client of clients) client.destroy()
    server.close()
    if (directory) {
      try {
        rmdirSync(directory)
      } catch {
        /* 不递归清理未知内容。 */
      }
    }
  }

  try {
    server.listen(endpoint)
    await once(server, 'listening')
    server.on('error', close)
    context.signal.throwIfAborted()
    context.signal.addEventListener('abort', close, { once: true })
    return { endpoint: key + ' ' + endpoint, close }
  } catch (error) {
    close()
    throw error
  }
}
