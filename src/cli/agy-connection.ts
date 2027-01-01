import { agyObservation } from './observations.js'
import { NativePermissions } from './native-permissions.js'
import { AgyEvents } from './agy-events.js'
import { openAgySession } from './agy-session.js'
import type {
  CliMessage,
  ConnectionHost,
  InteractiveConnection,
  OpenRequest,
  SendOutcome,
} from './interactive.js'
import { isRecord, JsonRpcClient, RpcRejectedError } from './json-rpc-client.js'
import type { TrustedAppTools } from './trusted-app-tools.js'

type Receipt = (outcome: SendOutcome) => void

/** agy 1.5.18 接到插话会提前结束前一个 prompt。最后一个请求才给出整轮用量。 */
export class AgyConnection implements InteractiveConnection {
  private readonly permissions: NativePermissions
  private readonly rpc: JsonRpcClient
  private readonly events: AgyEvents
  private readonly receipts = new Set<Receipt>()
  private readonly queued: { text: string; resolve: Receipt }[] = []
  private ready = false
  private sessionId: string | undefined
  private pending = 0
  private usage: unknown
  private ended = false
  private stopping: ((stopped: boolean) => void) | undefined

  constructor(
    private readonly host: ConnectionHost,
    private readonly tools: TrustedAppTools,
  ) {
    this.permissions = new NativePermissions(host)
    this.events = new AgyEvents((event) => host.emit(event), host.observe)
    this.rpc = new JsonRpcClient({
      jsonrpc: '2.0',
      write: (line) => host.write(line),
      notified: (method, params) => {
        if (method === '$/cancel_request')
          return this.permissions.cancel(params.requestId)
        if (
          this.ended ||
          !this.sessionId ||
          params.sessionId !== this.sessionId
        )
          return
        if (method === 'session/update' && isRecord(params.update))
          this.update(params.update)
      },
      requested: (method, params, id) => {
        if (method !== 'session/request_permission') return undefined
        if (
          this.host.approve &&
          this.sessionId &&
          params.sessionId === this.sessionId &&
          !this.ended &&
          !this.stopping
        )
          return this.permissions.agy(id, params)
        return { outcome: { outcome: 'cancelled' } }
      },
    })
  }

  receive(line: string): void {
    this.rpc.receive(line)
  }

  async open(request: OpenRequest): Promise<void> {
    try {
      const { id, model } = await openAgySession(
        this.rpc,
        request,
        this.tools,
        () => this.host.observe?.({ kind: 'handshake' }),
      )

      if (this.ended || this.stopping) return
      this.sessionId = id
      this.host.emit({ type: 'session', sessionId: id })
      if (typeof model === 'string')
        this.host.emit({
          type: 'model',
          model,
          source: request.model ? 'configured' : 'reported',
        })
      // agy 也有自己的定时任务工具，不能把宿主业务写到另一套计划中。
      this.prompt(
        request.prompt +
          '\n\n宿主工具规则：审批、澄清和派活请使用 agent_team 的对应工具。管理定时任务只能使用 mcp_agent_team_schedule_manage 进行变更，禁止使用内置 schedule。工具不可用时说明原因。',
        undefined,
        request.images,
      )
    } catch (error) {
      this.fail(error)
    }
  }

  send(message: CliMessage): Promise<SendOutcome> {
    if (this.ended || this.stopping || !this.pending)
      return Promise.resolve('rejected')
    return new Promise((resolve) => {
      this.queued.push({ text: message.text, resolve })
      this.flush()
    })
  }

  // agy 并发处理 stdin 请求。启动时连续写两条 prompt，模型可能先收到补充。
  // 等到本会话的进度才开放插话，且每次只让一个新请求接替正在处理的请求。
  private update(update: Record<string, unknown>): void {
    agyObservation(this.host.observe, update)
    this.events.update(update)
    if (
      update.sessionUpdate !== 'usage_update' &&
      update.sessionUpdate !== 'agent_message_chunk'
    )
      return
    this.ready = true
    this.flush()
  }

  private flush(): void {
    if (!this.ready || this.pending > 1 || this.stopping || this.ended) return
    const next = this.queued.shift()
    if (!next) return
    this.receipts.add(next.resolve)
    this.prompt(next.text, next.resolve)
  }

  private prompt(
    text: string,
    receipt?: Receipt,
    images: OpenRequest['images'] = [],
  ): void {
    this.pending++
    void this.rpc
      .request('session/prompt', {
        sessionId: this.sessionId,
        prompt: [
          { type: 'text', text },
          ...images.map(({ mimeType, bytes }) => ({
            type: 'image',
            mimeType,
            data: bytes.toString('base64'),
          })),
        ],
      })
      .then(
        (response) => this.completed(response),
        (error) => {
          // 明确拒绝插话时原请求仍然可能在执行。
          if (
            receipt &&
            error instanceof RpcRejectedError &&
            error.code === -32602 &&
            !this.ended
          ) {
            this.receipts.delete(receipt)
            receipt('rejected')
            this.settlePrompt()
          } else this.fail(error)
        },
      )
  }

  private completed(response: unknown): void {
    if (this.ended) return
    if (!isRecord(response)) return this.fail(new Error('Antigravity 响应无效'))
    if (response.stopReason === 'cancelled' && this.stopping) {
      this.stopping(true)
      return
    }
    if (response.stopReason !== 'end_turn')
      return this.fail(
        new Error(`Antigravity 未完成任务（${String(response.stopReason)}）`),
      )
    if (response.usage) this.usage = response.usage
    this.settlePrompt()
  }

  private settlePrompt(): void {
    this.pending--
    // 无进度的短回答可能直接结束，此时把排队消息作为同会话下一轮。
    this.ready = true
    this.flush()
    if (this.pending || this.stopping || this.ended) return
    this.ended = true
    this.resolveReceipts('delivered')
    this.events.finish(this.usage)
    this.host.finished()
  }

  private fail(error: unknown): void {
    if (this.ended) return
    this.ended = true
    this.resolveReceipts('unknown')

    const message =
      error instanceof Error ? error.message : 'Antigravity 执行失败'

    if (/authentication required/i.test(message))
      this.host.emit({
        type: 'error',
        message: 'Antigravity 认证失败，请先在本机登录 agy',
        details: { status: 401 },
      })
    else this.host.emit({ type: 'error', message })
    this.host.finished(this.pending ? 'stop' : 'exit')
  }

  private resolveReceipts(outcome: SendOutcome): void {
    for (const { resolve } of this.queued.splice(0)) resolve('rejected')
    for (const resolve of this.receipts) resolve(outcome)
    this.receipts.clear()
  }

  interrupt(): Promise<boolean> {
    if (this.ended || !this.pending) {
      this.close()
      return Promise.resolve(false)
    }
    return new Promise((resolve) => {
      this.stopping = resolve
      this.rpc.notify('session/cancel', { sessionId: this.sessionId })
    })
  }

  close(): void {
    this.ended = true
    this.resolveReceipts('unknown')
    this.stopping?.(false)
    this.rpc.close()
  }
}
