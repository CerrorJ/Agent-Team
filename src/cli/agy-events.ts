import { appToolNames } from './app-tools.js'
import { isRecord } from './json-rpc-client.js'
import type { Observation } from './interactive.js'
import type { CliEvent, CliRunStats } from './types.js'

type Fields = Record<string, unknown>

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const appTool = (name: string) =>
  appToolNames.find((tool) => name === `mcp_agent_team_${tool}`)

// agy 为每个工具补的说明不属于宿主工具入参，严格校验前必须去掉。
const toolInput = (update: Fields) => {
  const raw = update.rawInput ?? update.args
  if (!isRecord(raw)) return undefined
  const input = { ...raw }
  delete input.toolSummary
  return input
}

export class AgyEvents {
  private readonly tools = new Map<string, string | undefined>()
  private readonly workers = new Map<string, 'pending' | 'running' | 'ended'>()
  private readonly stats: CliRunStats = {}
  private answer = ''

  constructor(
    private readonly emit: (event: CliEvent) => void,
    private readonly observe?: (event: Observation) => void,
  ) {}

  update(update: Fields): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return this.chunk(update.content)
      case 'usage_update':
        return this.context(update)
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(update)
    }
  }

  private chunk(content: unknown): void {
    if (
      !isRecord(content) ||
      content.type !== 'text' ||
      typeof content.text !== 'string'
    )
      return
    this.answer += content.text
    this.emit({ type: 'assistant_preview', mode: 'append', text: content.text })
  }

  private context(update: Fields): void {
    if (count(update.size)) this.stats.contextWindowTokens = update.size
    if (count(update.used)) {
      this.stats.contextUsedTokens = update.used
      this.emit({ type: 'context', usedTokens: update.used })
    }
  }

  private tool(update: Fields): void {
    const id = update.toolCallId
    if (typeof id !== 'string' || !id) return

    if (!this.tools.has(id)) this.startTool(id, update)
    this.updateWorker(id, update)
    if (update.status !== 'completed' && update.status !== 'failed') return
    const output = update.rawOutput

    const failed =
      update.status === 'failed' ||
      (isRecord(output) && output.isError === true)

    const input = this.tools.get(id) ? toolInput(update) : undefined
    this.emit({
      type: 'tool_end',
      toolUseId: id,
      failed,
      ...(input ? { input } : {}),
    })
  }

  private updateWorker(id: string, { name, status }: Fields) {
    const state = this.workers.get(id)
    if (!state && name !== 'invoke_subagent') return
    if (state === 'ended') return
    if (status === 'pending') {
      if (!state) this.workers.set(id, 'pending')
      return
    }
    const ended = status === 'completed' || status === 'failed'
    const next = ended ? 'ended' : 'running'
    if (state === next) return
    // 工具更新可能只带 ID。完成状态优先，乱序的开始更新不能恢复计数。
    this.workers.set(id, next)
    this.observe?.({ kind: 'worker', id: id.slice(0, 160), state: next })
  }

  private startTool(id: string, update: Fields): void {
    const name = typeof update.name === 'string' ? update.name : 'tool'
    const toolName = appTool(name)
    this.tools.set(id, toolName)
    this.emit({
      type: 'tool_start',
      toolUseId: id,
      toolName: toolName ?? name.slice(0, 100),
      label: String(update.title ?? name).slice(0, 120),
    })
    if (toolName)
      this.emit({
        type: 'tool_call',
        toolUseId: id,
        toolName,
        input: toolInput(update),
      })
  }

  finish(usage: unknown): void {
    if (isRecord(usage)) {
      if (count(usage.totalTokens)) this.stats.totalTokens = usage.totalTokens
      if (count(usage.inputTokens)) this.stats.inputTokens = usage.inputTokens
      if (count(usage.outputTokens))
        this.stats.outputTokens = usage.outputTokens
      if (count(usage.cachedReadTokens))
        this.stats.cacheReadTokens = usage.cachedReadTokens
      if (count(usage.cachedWriteTokens))
        this.stats.cacheCreationTokens = usage.cachedWriteTokens
    }
    this.emit({ type: 'result', answer: this.answer, stats: this.stats })
  }
}
