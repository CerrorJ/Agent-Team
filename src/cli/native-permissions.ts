import type { ConnectionHost } from './interactive.js'
import { isRecord } from './json-rpc-client.js'

type Fields = Record<string, unknown>
type Key = string | number

/** 只在原始协议请求上答复一次。连接中断、工具撤回、过长或不完整的参数均不能授权。 */
export class NativePermissions {
  private readonly requests = new Map<Key, AbortController>()
  private readonly seen = new Set<Key>()
  constructor(private readonly host: ConnectionHost) {}
  cancel(id: unknown) {
    if (typeof id === 'number' || typeof id === 'string')
      this.requests.get(id)?.abort()
  }
  async ask(id: Key, tool: string, params: unknown): Promise<boolean> {
    const { approve, signal } = this.host
    if (!approve || !signal || signal.aborted || this.seen.has(id)) return false
    this.seen.add(id)
    const control = new AbortController()
    this.requests.set(id, control)
    const active = AbortSignal.any([control.signal, signal])
    try {
      const detail = JSON.stringify(params, null, 2)
      if (!detail || detail.length > 8192 || detail === '{}') return false
      const answer = await approve({ tool, detail }, active)
      return answer && !active.aborted
    } catch {
      return false
    } finally {
      this.requests.delete(id)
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
    const allowed =
      typeof request.tool_name === 'string' &&
      isRecord(request.input) &&
      (await this.ask(id, request.tool_name, request.input))

    return {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: id,
        response: allowed
          ? { behavior: 'allow', updatedInput: request.input }
          : { behavior: 'deny', message: 'Permission denied' },
      },
    }
  }
}
