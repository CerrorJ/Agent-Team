import { codexObservation } from './observations.js'
import { NativePermissions } from './native-permissions.js'
import { CodexItemEvents, tokenStats, turnError } from './codex-app-events.js'
import { openCodexThread } from './codex-thread.js'
import {
  WorkNotStartedError,
  type CliMessage,
  type ConnectionHost,
  type InteractiveConnection,
  type OpenRequest,
  type SendOutcome,
} from './interactive.js'
import { isRecord, JsonRpcClient, RpcRejectedError } from './json-rpc-client.js'
import type { CliRunStats } from './types.js'

type Fields = Record<string, unknown>

/** 写出 turn/start 之后没有答复就无法判断模型是否已开始，只能按失败处理。 */
const turnStartTimeoutMs = 60_000

interface SentMessage {
  /** Codex 已受理，但还没有写入会话。 */
  accepted: boolean
  settle: (outcome: SendOutcome) => void
}

const textInput = (text: string) => [{ type: 'text', text }]

/**
 * 默认拒绝未接管的请求。只有本段启用且身份匹配的命令和提问进入交互通道。
 */
const serverReplies: Record<string, Fields> = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'mcpServer/elicitation/request': { action: 'cancel' },
}

/**
 * 一段执行对应一个 app-server 进程、一个会话和一个 turn。
 * 子代理和旧 turn 的通知共用同一条连接，因此只处理本会话当前 turn 的内容。
 */
export class CodexConnection implements InteractiveConnection {
  private readonly permissions: NativePermissions
  private readonly rpc: JsonRpcClient
  private readonly items = new CodexItemEvents()
  private readonly sent = new Map<string, SentMessage>()
  private readonly interruptWaiters: ((stopped: boolean) => void)[] = []
  private threadId: string | undefined
  private model: string | undefined
  private turnId: string | undefined
  private stats: CliRunStats | undefined
  private errorReported = false
  private ended = false

  constructor(
    private readonly host: ConnectionHost,
    private readonly modelProvider?: string,
  ) {
    this.permissions = new NativePermissions(host)
    this.rpc = new JsonRpcClient({
      write: (line) => host.write(line),
      notified: (method, params) => this.notified(method, params),
      requested: (method, params, id) => this.serverRequest(method, params, id),
    })
  }

  private serverRequest(method: string, params: Fields, id: string | number) {
    const active =
      this.turnId &&
      params.threadId === this.threadId &&
      params.turnId === this.turnId &&
      !this.ended

    if (method === 'item/tool/requestUserInput')
      return active ? this.permissions.codexInput(id, params) : { answers: {} }
    if (
      method === 'item/commandExecution/requestApproval' &&
      this.host.approve &&
      active
    )
      return this.permissions.codex(id, params)
    return serverReplies[method]
  }

  async open(request: OpenRequest): Promise<void> {
    const { id: threadId, model } = await openCodexThread(this.rpc, {
      ...request,
      ...(this.host.observe
        ? { handshakeReady: () => this.host.observe?.({ kind: 'handshake' }) }
        : {}),
      threadEffort: (effort) =>
        this.host.observe?.({ kind: 'threadEffort', effort }),
      nativeApproval: Boolean(this.host.approve),
      modelProvider: this.modelProvider,
    })

    this.threadId = threadId
    this.model = model
    try {
      const response = await this.rpc.request(
        'turn/start',
        {
          threadId,
          input: [
            ...textInput(request.prompt),
            ...(request.images ?? []).map(({ path }) => ({
              type: 'localImage',
              path,
            })),
          ],
          ...(request.reasoningEffort
            ? { effort: request.reasoningEffort }
            : {}),
        },
        turnStartTimeoutMs,
      )

      this.activate(response)
    } catch (error) {
      if (error instanceof RpcRejectedError && !this.turnId)
        throw new WorkNotStartedError('turn_rejected')
      if (!this.turnId) throw error
    }
  }

  /**
   * turn/steer 成功只表示受理；实测受理后立即中断，消息不会进入会话。
   * 因此以 Codex 回显带同一 clientId 的用户消息为送达依据。
   */
  send(message: CliMessage): Promise<SendOutcome> {
    if (!this.turnId || this.ended) return Promise.resolve('rejected')
    return new Promise((resolve) => {
      const entry: SentMessage = {
        accepted: false,
        settle: (outcome) => {
          if (this.sent.delete(message.id)) resolve(outcome)
        },
      }

      this.sent.set(message.id, entry)
      this.rpc
        .request('turn/steer', {
          threadId: this.threadId,
          expectedTurnId: this.turnId,
          clientUserMessageId: message.id,
          input: textInput(message.text),
        })
        .then(
          () => {
            entry.accepted = true
            if (this.ended) entry.settle('unknown')
          },
          (error: unknown) =>
            entry.settle(
              error instanceof RpcRejectedError ? 'rejected' : 'unknown',
            ),
        )
    })
  }

  interrupt(): Promise<boolean> {
    if (!this.turnId || this.ended) return Promise.resolve(this.ended)
    return new Promise((resolve) => {
      this.interruptWaiters.push(resolve)
      // 答复只表示收到请求；真正停下以 turn/completed 为准。
      this.rpc
        .request('turn/interrupt', {
          threadId: this.threadId,
          turnId: this.turnId,
        })
        .catch(() => undefined)
    })
  }

  receive(line: string): void {
    this.rpc.receive(line)
  }

  close(): void {
    this.rpc.close()
    for (const entry of [...this.sent.values()]) entry.settle('unknown')
    this.releaseInterrupts(this.ended)
  }

  /** 答复和 turn/started 通知谁先到都可以；会话标识等模型真正开始后才上报。 */
  private activate(value: unknown): void {
    const turn = isRecord(value) ? value.turn : undefined
    if (this.turnId || !isRecord(turn) || typeof turn.id !== 'string') return
    this.turnId = turn.id
    if (this.model)
      this.host.emit({ type: 'model', model: this.model, source: 'reported' })
    this.host.emit({ type: 'session', sessionId: this.threadId! })
  }

  private notified(method: string, params: Fields): void {
    if (this.ended || !this.threadId || params.threadId !== this.threadId)
      return
    if (method === 'serverRequest/resolved')
      return this.permissions.cancel(params.requestId)
    if (method === 'turn/started') return this.activate(params)
    if (method === 'turn/completed') return this.completed(params.turn)
    if (this.turnId && params.turnId === this.turnId)
      this.progressed(method, params)
  }

  private progressed(method: string, params: Fields): void {
    const item = isRecord(params.item) ? params.item : {}
    codexObservation(this.host.observe, method, params)
    switch (method) {
      case 'item/started':
        this.echoed(item)
        return this.emit(this.items.started(item))
      case 'item/completed':
        this.echoed(item)
        return this.emit(this.items.completed(item))
      case 'item/agentMessage/delta':
        return this.emit(
          this.items.delta(String(params.itemId), String(params.delta ?? '')),
        )
      case 'thread/tokenUsage/updated':
        return this.measured(params.tokenUsage)
      case 'error':
        // Codex 自己会重试的断线不是结论，不能据此判定失败。
        if (params.willRetry !== true) this.failed(params.error)
    }
  }

  private echoed(item: Fields): void {
    if (item.type === 'userMessage' && typeof item.clientId === 'string')
      this.sent.get(item.clientId)?.settle('delivered')
  }

  private measured(usage: unknown): void {
    this.stats = tokenStats(usage) ?? this.stats
    const usedTokens = this.stats?.contextUsedTokens
    if (usedTokens !== undefined)
      this.host.emit({ type: 'context', usedTokens })
  }

  private failed(error: unknown): void {
    if (this.errorReported) return
    this.errorReported = true
    this.host.emit(turnError(error))
  }

  private completed(turn: unknown): void {
    if (!isRecord(turn) || !this.turnId || turn.id !== this.turnId) return
    this.ended = true
    if (turn.status !== 'completed')
      this.failed(turn.error ?? { message: 'Codex 中断了本次执行' })
    if (this.stats) this.host.emit({ type: 'stats', stats: this.stats })
    this.settleUnechoed(turn.status === 'completed')
    this.releaseInterrupts(true)
    this.host.finished()
  }

  /**
   * 被中断或失败的 turn 不会再写入没有回显的消息。正常结束前 Codex 会处理完已受理的
   * 消息，仍没有回显说明与预期不符，不能断定没写入；答复可能与结束通知同时到达，
   * 还没有答复的要等到答复或断开再下结论。
   */
  private settleUnechoed(finished: boolean): void {
    for (const entry of [...this.sent.values()])
      if (!finished) entry.settle('rejected')
      else if (entry.accepted) entry.settle('unknown')
  }

  private releaseInterrupts(stopped: boolean): void {
    for (const release of this.interruptWaiters.splice(0)) release(stopped)
  }

  private emit(events: ReturnType<CodexItemEvents['started']>): void {
    for (const event of events) this.host.emit(event)
  }
}
