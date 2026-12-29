import type { ProviderErrorDetails } from '../core/provider-error.js'
import { codexToolEnded, codexToolStarted } from './codex-items.js'
import { isRecord } from './json-rpc-client.js'
import type { CliEvent, CliRunStats } from './types.js'

type Fields = Record<string, unknown>

/** app-server 的条目字段用驼峰命名；换成 exec 的写法后共用同一套翻译。 */
const itemTypes: Record<string, string> = {
  commandExecution: 'command_execution',
  fileChange: 'file_change',
  mcpToolCall: 'mcp_tool_call',
  webSearch: 'web_search',
}

const asExecItem = (item: Fields): Fields => ({
  ...item,
  type: itemTypes[String(item.type)] ?? item.type,
  exit_code: item.exitCode,
  // 被拒绝执行的命令没有退出码，不能显示成已完成。
  status: item.status === 'declined' ? 'failed' : item.status,
})

/** 花费上限类错误都需要用户处理，归入额度用尽，不自动重试。 */
const spendLimits = new Set([
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
])

const snakeCase = (name: string): string =>
  name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)

/** codexErrorInfo 是字符串，或以错误名为键、可能带 HTTP 状态码的对象。 */
const errorDetails = (info: unknown): ProviderErrorDetails => {
  if (typeof info === 'string')
    return {
      code: spendLimits.has(info) ? 'quota_exceeded' : snakeCase(info),
    }
  if (!isRecord(info)) return {}
  const [name, body] = Object.entries(info)[0] ?? []
  if (!name) return {}
  const status = isRecord(body) ? body.httpStatusCode : undefined
  return {
    code: snakeCase(name),
    ...(typeof status === 'number' ? { status } : {}),
  }
}

export const turnError = (error: unknown): CliEvent => {
  const fields = isRecord(error) ? error : {}

  const message = [fields.message, fields.additionalDetails]
    .filter((part) => typeof part === 'string' && part)
    .join('\n')

  return {
    type: 'error',
    message: message || 'Codex 执行失败',
    details: errorDetails(fields.codexErrorInfo),
  }
}

const tokens = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const withoutMissing = (stats: Record<string, number | undefined>) =>
  Object.fromEntries(
    Object.entries(stats).filter(([, value]) => value !== undefined),
  ) as CliRunStats

/** total 与 exec 相同，是整段会话的累计；last 是最近一次模型调用占用的上下文。 */
export const tokenStats = (usage: unknown): CliRunStats | undefined => {
  if (!isRecord(usage) || !isRecord(usage.total)) return undefined
  const { total } = usage
  const inputTokens = tokens(total.inputTokens)
  const outputTokens = tokens(total.outputTokens)
  return withoutMissing({
    totalTokens:
      inputTokens === undefined && outputTokens === undefined
        ? undefined
        : (inputTokens ?? 0) + (outputTokens ?? 0),
    inputTokens,
    outputTokens,
    cacheReadTokens: tokens(total.cachedInputTokens),
    contextUsedTokens: isRecord(usage.last)
      ? tokens(usage.last.totalTokens)
      : undefined,
    contextWindowTokens: tokens(usage.modelContextWindow),
  })
}

/** 逐字输出：每条回复自成一块；已逐字发出的回复在结束时不再整段重复。 */
export class CodexItemEvents {
  private readonly streamed = new Set<string>()

  started(item: Fields): CliEvent[] {
    return codexToolStarted(asExecItem(item))
  }

  delta(itemId: string, text: string): CliEvent[] {
    const append: CliEvent = { type: 'assistant_preview', mode: 'append', text }
    if (this.streamed.has(itemId)) return [append]
    this.streamed.add(itemId)
    return [{ type: 'assistant_preview', mode: 'boundary', text: '' }, append]
  }

  completed(item: Fields): CliEvent[] {
    if (item.type !== 'agentMessage')
      return codexToolEnded(asExecItem(item), true)
    if (typeof item.text !== 'string') return []
    const { text } = item
    const result: CliEvent = { type: 'result', answer: text }
    return this.streamed.has(String(item.id))
      ? [result]
      : [{ type: 'assistant_preview', mode: 'replace', text }, result]
  }
}
