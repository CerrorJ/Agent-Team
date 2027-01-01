import { claudeObservation } from './observations.js'
import { NativePermissions } from './native-permissions.js'
import { randomUUID } from 'node:crypto'
import { ClaudeTurns, isRequest } from './claude-turns.js'
import { minimumInteractiveVersion, versionAtLeast } from './cli-version.js'
import {
  WorkNotStartedError,
  type CliMessage,
  type ConnectionHost,
  type InteractiveConnection,
  type OpenRequest,
  type SendOutcome,
} from './interactive.js'
import { isRecord } from './json-rpc-client.js'
import { armTimeout } from './timeout.js'
import type { CliEvent } from './types.js'

type Fields = Record<string, unknown>

/** 送达回显、撤回与生命周期事件已在此版本实测；更早的版本不使用双向执行。 */
const oldestVersion = minimumInteractiveVersion.claude

const handshakeTimeoutMs = 60_000

interface Handshake {
  id: string
  resolve: (response: Fields) => void
  reject: (error: Error) => void
}

const fieldsOf = (value: unknown): Fields => (isRecord(value) ? value : {})

/**
 * 一段执行对应一个 `claude -p` 进程，消息经 stdin 逐条送入（stream-json）。
 * Claude 按轮工作：命令之间收到的插话并入当前一轮，最后回答生成时收到的另起一轮，
 * 因此一段里可能有多个 result，没有未读消息时才算完成。
 */
export class ClaudeConnection implements InteractiveConnection {
  private readonly permissions: NativePermissions
  /** 已写出、Claude 还没有回显的插话。 */
  private readonly sent = new Map<string, (outcome: SendOutcome) => void>()
  private readonly turns = new ClaudeTurns()
  private readonly interruptWaiters: ((stopped: boolean) => void)[] = []
  private handshake: Handshake | undefined
  private firstMessage: string | undefined
  private started: (() => void) | undefined
  private working = false
  private followsSupplement = false
  private backgroundTasks = 0
  private state: 'open' | 'draining' | 'ended' = 'open'

  constructor(
    private readonly host: ConnectionHost,
    private readonly parse: (line: string) => CliEvent[],
    hostServer?: string,
  ) {
    this.permissions = new NativePermissions(host, hostServer)
  }

  async open(request: OpenRequest): Promise<void> {
    const response = await this.initialize()
    this.host.observe?.({ kind: 'handshake' })
    if (!versionAtLeast(String(response.claude_code_version), oldestVersion))
      throw new WorkNotStartedError('unsupported_version')
    await new Promise<void>((resolve) => {
      this.started = resolve
      this.working = true
      this.firstMessage = this.writeMessage(
        request.prompt,
        randomUUID(),
        request.images,
      )
    })
  }

  /** Claude 报告开始处理时消息可能还没有存入会话，强制结束会丢失；以回显为送达依据。 */
  send(message: CliMessage): Promise<SendOutcome> {
    if (!this.firstMessage || this.state !== 'open')
      return Promise.resolve('rejected')
    return new Promise((resolve) => {
      const uuid = randomUUID()
      this.sent.set(uuid, resolve)
      this.writeMessage(message.text, uuid)
    })
  }

  /** 先撤回没有读到的插话，否则中断后 Claude 会接着处理它们。 */
  interrupt(): Promise<boolean> {
    if (this.state !== 'open' || !this.firstMessage)
      return Promise.resolve(this.state === 'ended')
    return new Promise((resolve) => {
      this.interruptWaiters.push(resolve)
      for (const uuid of this.sent.keys())
        this.control({ subtype: 'cancel_async_message', message_uuid: uuid })
      this.control({ subtype: 'interrupt' })
    })
  }

  receive(line: string): void {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(message) || this.state === 'ended') return
    switch (message.type) {
      case 'control_response':
        return this.answered(fieldsOf(message.response))
      case 'control_cancel_request':
        return this.permissions.cancel(message.request_id)
      case 'control_request':
        return this.permission(message.request_id, message.request)
      case 'command_lifecycle':
        return this.moved(String(message.command_uuid), message.state)
      case 'result':
        return this.turnEnded(this.parse(line))
    }
    claudeObservation(this.host.observe, message)
    this.observe(message)
    for (const event of this.parse(line)) this.host.emit(event)
  }

  close(): void {
    const finished = this.state === 'ended'
    // 先标记结束：进程意外退出时，清理未决消息不能被当成工作已完成。
    this.state = 'ended'
    this.handshake?.reject(new WorkNotStartedError('open_unanswered'))
    this.started?.()
    for (const uuid of [...this.sent.keys()]) this.settle(uuid, 'unknown')
    this.releaseInterrupts(finished)
  }

  private async initialize(): Promise<Fields> {
    let timer: NodeJS.Timeout | undefined
    try {
      return await new Promise<Fields>((resolve, reject) => {
        this.handshake = { id: '', resolve, reject }
        timer = armTimeout(
          () => reject(new WorkNotStartedError('open_unanswered')),
          handshakeTimeoutMs,
        )
        this.handshake.id = this.control({ subtype: 'initialize' })
      })
    } finally {
      clearTimeout(timer)
      this.handshake = undefined
    }
  }

  private control(request: Fields): string {
    const id = randomUUID()
    this.write({ type: 'control_request', request_id: id, request })
    return id
  }

  private writeMessage(
    text: string,
    uuid: string = randomUUID(),
    images: OpenRequest['images'] = [],
  ): string {
    this.write({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text },
          ...images.map(({ mimeType, bytes }) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: mimeType,
              data: bytes.toString('base64'),
            },
          })),
        ],
      },
      parent_tool_use_id: null,
      uuid,
    })
    return uuid
  }

  private write(message: Fields): void {
    this.host.write(JSON.stringify(message))
  }

  private answered(response: Fields): void {
    if (!this.handshake || response.request_id !== this.handshake.id) return
    if (response.subtype === 'success')
      this.handshake.resolve(fieldsOf(response.response))
    else this.handshake.reject(new WorkNotStartedError('open_rejected'))
  }

  /** 权限已由启动参数决定，正常不会收到询问；不答复会让 Claude 一直等待。 */
  private permission(id: unknown, request: unknown) {
    if (
      !this.host.approve ||
      !this.firstMessage ||
      typeof id !== 'string' ||
      !isRecord(request) ||
      request.subtype !== 'can_use_tool'
    )
      return this.refuse(id)
    void this.permissions.claude(id, request).then((reply) => {
      if (!this.host.signal?.aborted && this.state === 'open') this.write(reply)
    })
  }
  private refuse(id: unknown): void {
    const response = { subtype: 'error', request_id: id, error: '不支持' }
    this.write({ type: 'control_response', response })
  }

  private moved(uuid: string, state: unknown): void {
    if (state === 'started') {
      // 上一轮已经结束才开始处理的插话，会得到单独的回答。
      if (!this.working && this.sent.has(uuid)) this.followsSupplement = true
      this.working = true
      if (uuid === this.firstMessage) this.started?.()
    }
    if (state === 'cancelled') this.settle(uuid, 'rejected')
    if (state === 'completed') this.settle(uuid, 'delivered')
  }

  private observe(message: Fields): void {
    if (message.type === 'user' && message.isReplay === true)
      this.settle(String(message.uuid), 'delivered')
    if (
      message.subtype === 'background_tasks_changed' &&
      Array.isArray(message.tasks)
    )
      this.backgroundTasks = message.tasks.length
  }

  private turnEnded(events: CliEvent[]): void {
    // 续接失败等启动错误先于握手答复到达；此时模型没有收到内容。
    if (this.handshake)
      return this.handshake.reject(new WorkNotStartedError('open_rejected'))
    for (const event of events)
      this.host.emit(
        event.type === 'result'
          ? this.turns.merge(event, this.followsSupplement)
          : event,
      )
    this.working = false
    this.followsSupplement = false
    this.started?.()
    this.releaseInterrupts(true)
    // 出错或提出请求后不能再继续，而 Claude 会马上处理还没读到的插话。
    const halted = events.some((event) => event.type === 'error')
    if (this.sent.size > 0 && (halted || events.some(isRequest)))
      return this.end('stop')
    this.conclude()
  }

  private conclude(): void {
    if (this.working || this.sent.size > 0 || this.state === 'ended') return
    if (this.backgroundTasks === 0) return this.end('exit')
    if (this.state === 'draining') return
    this.state = 'draining'
    this.host.drain()
  }

  private end(how: 'exit' | 'stop'): void {
    this.state = 'ended'
    this.host.finished(how)
  }

  private settle(uuid: string, outcome: SendOutcome): void {
    const resolve = this.sent.get(uuid)
    if (!resolve) return
    this.sent.delete(uuid)
    resolve(outcome)
    this.conclude()
  }

  private releaseInterrupts(stopped: boolean): void {
    for (const release of this.interruptWaiters.splice(0)) release(stopped)
  }
}
