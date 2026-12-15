import type { Writable } from 'node:stream'
import { spawnCli } from '../cli/spawn-cli.js'
import { readCliJson } from './codex-usage-probe.js'

const requestId = 'linepin-model-catalog'

export const startClaudeModelsProbe = (cwd: string) =>
  spawnCli(
    'claude',
    [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--restricted',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--settings',
      '{"disableAllHooks":true}',
      '--tools',
      '',
    ],
    { cwd, stdio: ['pipe', 'pipe', 'pipe'] },
  )

/** 只发初始化握手，关闭 stdin。没有用户消息、推理或文件操作。 */
export const requestClaudeModels = (stdin: Writable): void => {
  stdin.on('error', () => undefined)
  stdin.end(
    JSON.stringify({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'initialize' },
    }) + '\n',
  )
}

type Catalog = { id: string; name: string }[]
export const readCliModels = (
  cli: 'codex' | 'claude',
  output: string,
): Catalog => {
  const lines = output.split(/\r?\n/).map(readCliJson)

  const payload =
    cli === 'codex'
      ? asRecord(lines.find((line) => line.id === 2)?.result)?.data
      : claudeModels(lines)

  if (!Array.isArray(payload)) return []
  const catalog = new Map<string, string>()
  for (const entry of payload) {
    const model = readModel(cli, entry)
    if (model) catalog.set(model.id, model.name)
  }
  return [...catalog].slice(0, 64).map(([id, name]) => ({ id, name }))
}

const readModel = (cli: 'codex' | 'claude', entry: unknown) => {
  const item = asRecord(entry)
  if (!item || item.hidden === true) return
  const id = cli === 'claude' ? item.value : item.model
  if (
    typeof id !== 'string' ||
    id === 'default' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,199}$/.test(id)
  )
    return

  const label =
    typeof item.displayName === 'string' ? item.displayName.trim() : ''

  return { id, name: validLabel(label) ? label : id.slice(0, 150) }
}

const validLabel = (value: string) =>
  Boolean(value && value.length <= 150 && !/[\r\n\t]/.test(value))

const claudeModels = (lines: Record<string, unknown>[]): unknown => {
  for (const line of lines) {
    const reply = asRecord(line.response)
    if (
      line.type === 'control_response' &&
      reply?.request_id === requestId &&
      reply.subtype === 'success'
    )
      return asRecord(reply.response)?.models
  }
  return undefined
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined
