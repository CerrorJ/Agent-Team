import type { Writable } from 'node:stream'
import { spawnCli } from '../cli/spawn-cli.js'
import { readCliJson } from './codex-usage-probe.js'
import {
  modelEffortSchema,
  type CliCheckResult,
} from './cli-check-contracts.js'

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

type CatalogModel = NonNullable<CliCheckResult['models']>[number]
export const readCliModels = (
  cli: 'codex' | 'claude',
  output: string,
): CatalogModel[] => {
  const lines = output.split(/\r?\n/).map(readCliJson)

  const payload =
    cli === 'codex'
      ? asRecord(lines.find((line) => line.id === 2)?.result)?.data
      : claudeModels(lines)

  if (!Array.isArray(payload)) return []

  const entries = payload.map(asRecord).filter((entry) => entry !== undefined)

  const catalog = new Map<string, CatalogModel>()
  for (const entry of entries) {
    const model = readModel(cli, entry)
    if (model) catalog.set(model.id, model)
  }
  const models = [...catalog.values()].slice(0, 64)
  const defaultId = defaultModel(cli, entries)
  return models.map((model) =>
    model.id === defaultId ? { ...model, isDefault: true as const } : model,
  )
}

const readModel = (
  cli: 'codex' | 'claude',
  item: Record<string, unknown>,
): CatalogModel | undefined => {
  if (item.hidden === true) return
  const id = modelId(cli, item)
  if (!id || id === 'default') return

  const label =
    typeof item.displayName === 'string' ? item.displayName.trim() : ''

  const efforts = cli === 'claude' ? claudeEfforts(item) : codexEfforts(item)
  return {
    id,
    name: validLabel(label) ? label : id.slice(0, 150),
    ...(efforts ? { efforts } : {}),
  }
}

const modelId = (cli: 'codex' | 'claude', item: Record<string, unknown>) => {
  const id = cli === 'claude' ? item.value : item.model
  return typeof id === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,199}$/.test(id)
    ? id
    : undefined
}

/** Claude 单列一项 default，用它实际指向的模型对应到列表中的同一项。 */
const defaultModel = (
  cli: 'codex' | 'claude',
  entries: Record<string, unknown>[],
): string | undefined => {
  if (cli === 'codex') {
    const entry = entries.find((item) => item.isDefault === true)
    return entry && modelId(cli, entry)
  }

  const target = entries.find((item) => item.value === 'default')?.resolvedModel
  if (typeof target !== 'string') return undefined

  const entry = entries.find(
    (item) => item.value !== 'default' && item.resolvedModel === target,
  )

  return entry && modelId(cli, entry)
}

const claudeEfforts = (item: Record<string, unknown>) =>
  item.supportsEffort === false ? [] : effortList(item.supportedEffortLevels)

const codexEfforts = (item: Record<string, unknown>) =>
  Array.isArray(item.supportedReasoningEfforts)
    ? effortList(
        item.supportedReasoningEfforts.map(
          (entry) => asRecord(entry)?.reasoningEffort,
        ),
      )
    : undefined

const effortList = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined

  const efforts = value.flatMap((entry) => {
    const effort = modelEffortSchema.safeParse(entry)
    return effort.success ? [effort.data] : []
  })

  return [...new Set(efforts)].slice(0, 12)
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
