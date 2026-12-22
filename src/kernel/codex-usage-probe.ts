import type { Readable, Writable } from 'node:stream'
import { createInterface } from 'node:readline'
import { spawnCli } from '../cli/spawn-cli.js'
import { usageWindowSchema, type CliUsage } from './live-cli-contracts.js'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

export const readCliJson = (line: string): Record<string, unknown> => {
  try {
    const message: unknown = JSON.parse(line)
    return isRecord(message) ? message : {}
  } catch {
    return {}
  }
}

const handshakeId = 1
const usageId = 2

export const startCodexUsageProbe = (cwd: string) =>
  spawnCli('codex', ['app-server', '--stdio'], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

/** Only initialize and read the signed-in CLI account's rate limits. No turn is started. */
type RpcChild = { stdin: Writable; stdout: Readable }
export const requestCodexUsage = (child: RpcChild) =>
  requestCodex(child, 'account/rateLimits/read')
export const requestCodexModels = (child: RpcChild) =>
  requestCodex(child, 'model/list')

const requestCodex = (
  child: RpcChild,
  method: 'account/rateLimits/read' | 'model/list',
) => {
  const lines = createInterface({ input: child.stdout })

  const send = (value: object) =>
    child.stdin.write(JSON.stringify(value) + '\n')

  let initialized = false
  child.stdin.on('error', () => lines.close())
  lines.on('line', (line) => {
    if (!child.stdin.writable) {
      lines.close()
      return
    }
    const message = readCliJson(line)
    if (
      message.id === usageId ||
      (message.id === handshakeId && message.error)
    ) {
      child.stdin.end()
      lines.close()
    } else if (
      !initialized &&
      message.id === handshakeId &&
      isRecord(message.result)
    ) {
      initialized = true
      send({ method: 'initialized' })
      send({
        id: usageId,
        method,
        ...(method === 'model/list'
          ? { params: { limit: 64, includeHidden: false } }
          : {}),
      })
    }
  })
  send({
    id: handshakeId,
    method: 'initialize',
    params: { clientInfo: { name: 'linepin', version: '1' } },
  })
}

export const readCodexUsage = (
  output: string,
  observedAt: string,
): CliUsage | undefined => {
  const response = output
    .split(/\r?\n/)
    .map(readCliJson)
    .find((line) => line.id === usageId)

  if (!isRecord(response?.result)) return undefined
  const limits = response.result.rateLimits
  if (
    !isRecord(limits) ||
    (limits.limitId != null && limits.limitId !== 'codex')
  )
    return undefined
  const windows = [limits.primary, limits.secondary].flatMap(readWindow)
  return windows.length ? { windows, observedAt } : undefined
}

const readWindow = (raw: unknown) => {
  if (!isRecord(raw)) return []

  const result = usageWindowSchema.safeParse({
    minutes: raw.windowDurationMins,
    usedPercent: raw.usedPercent,
    ...(raw.resetsAt == null ? {} : { resetsAt: raw.resetsAt }),
  })

  return result.success ? [result.data] : []
}
