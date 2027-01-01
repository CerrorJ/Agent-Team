import {
  claudeForm,
  codexForm,
  type NativeQuestions,
} from './native-questions.js'
import type { ConnectionHost, NativeOperation } from './interactive.js'
import { isRecord } from './json-rpc-client.js'

type Fields = Record<string, unknown>
type Key = string | number

/** 只在原始协议请求上答复一次。连接中断、工具撤回、过长或不完整的参数均不能授权。 */
export class NativePermissions {
  private readonly requests = new Map<Key, AbortController>()
  private readonly seen = new Set<Key>()
  constructor(
    private readonly host: ConnectionHost,
    private readonly claudeHost?: string,
  ) {}
  cancel(id: unknown) {
    if (typeof id === 'number' || typeof id === 'string')
      this.requests.get(id)?.abort()
  }
  private async withRequest<T>(
    id: Key,
    send: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | null> {
    const { signal } = this.host
    if (!signal || signal.aborted || this.seen.has(id)) return null
    this.seen.add(id)
    const control = new AbortController()
    this.requests.set(id, control)
    const active = AbortSignal.any([control.signal, signal])
    try {
      const result = await send(active)
      return active.aborted ? null : result
    } catch {
      return null
    } finally {
      this.requests.delete(id)
    }
  }
  async ask(id: Key, tool: string, params: unknown): Promise<boolean> {
    const { approve } = this.host
    if (!approve) return false
    return (
      (await this.withRequest(id, async (active) => {
        const detail = JSON.stringify(params, null, 2)
        if (!detail || detail.length > 8192) return false
        const operation = this.operation(tool, detail)
        return operation ? approve(operation, active) : false
      })) === true
    )
  }

  private operation(tool: string, detail: string): NativeOperation | undefined {
    // Claude MCP 工具可以合法地没有参数。保留对空命令及不明工具请求的拒绝。
    if (detail === '{}' && !/^mcp__[a-zA-Z0-9_-]+__[a-zA-Z0-9_-]+$/.test(tool))
      return undefined
    const prefix = this.claudeHost ? 'mcp__' + this.claudeHost + '__' : ''
    if (!prefix || !tool.startsWith(prefix)) return { tool, detail }
    return {
      tool,
      detail,
      purpose:
        tool.slice(prefix.length) === 'schedule_query'
          ? 'host-query'
          : 'host-request',
    }
  }

  private async answers(id: Key, questions: NativeQuestions) {
    const { askQuestions } = this.host
    if (!askQuestions) return null
    return this.withRequest(id, (signal) => askQuestions(questions, signal))
  }
  async codexInput(id: Key, params: Fields) {
    const form = codexForm(params.questions)
    if (!form) return { answers: {} }
    const reply = await this.answers(id, form.questions)
    return {
      answers: reply
        ? Object.fromEntries(
            form.ids.map((key, i) => [key, { answers: reply[i] }]),
          )
        : {},
    }
  }
  private async claudeInput(id: Key, input: Fields) {
    const form = claudeForm(input)
    if (!form) return
    const reply = await this.answers(id, form.questions)
    if (!reply) return
    return {
      questions: input.questions,
      answers: Object.fromEntries(
        form.ids.map((key, i) => [key, reply[i]!.join(', ')]),
      ),
    }
  }
  async codex(id: Key, params: Fields) {
    if (
      typeof params.command !== 'string' ||
      !params.command.trim() ||
      typeof params.cwd !== 'string'
    )
      return { decision: 'decline' }
    const allow = await this.ask(id, 'Codex · command', params)
    return { decision: allow ? 'accept' : 'decline' }
  }
  async agy(id: Key, params: Fields) {
    const options = Array.isArray(params.options)
      ? params.options.filter(isRecord)
      : []

    const choice = (kind: string) =>
      options.find((item) => item.kind === kind)?.optionId

    const cancel = { outcome: { outcome: 'cancelled' } }
    if (
      !isRecord(params.toolCall) ||
      !isRecord(params.toolCall.rawInput) ||
      typeof choice('allow_once') !== 'string'
    )
      return cancel
    const allow = await this.ask(id, 'Antigravity · tool', params.toolCall)
    const optionId = choice(allow ? 'allow_once' : 'reject_once')
    return typeof optionId === 'string'
      ? { outcome: { outcome: 'selected', optionId } }
      : cancel
  }
  async claude(id: string, request: Fields) {
    const input = isRecord(request.input) ? request.input : undefined

    const updatedInput =
      input && typeof request.tool_name === 'string'
        ? await this.claudeReply(id, request.tool_name, input)
        : undefined

    return {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: id,
        response: updatedInput
          ? { behavior: 'allow', updatedInput }
          : { behavior: 'deny', message: 'Permission denied' },
      },
    }
  }

  private async claudeReply(id: string, tool: string, input: Fields) {
    if (tool === 'AskUserQuestion') return this.claudeInput(id, input)
    return (await this.ask(id, tool, input)) ? input : undefined
  }
}
