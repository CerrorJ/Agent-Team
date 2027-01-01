import { armTimeout } from './timeout.js'

/** 对方明确拒绝了请求。 */
export class RpcRejectedError extends Error {
  constructor(
    message: string,
    readonly code?: unknown,
  ) {
    super(message)
  }
}

/** 没有等到答复：超时或连接断开，不能判断对方是否已经处理。 */
export class RpcUnansweredError extends Error {}

type Params = Record<string, unknown>

interface PendingCall {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | undefined
}

export const isRecord = (value: unknown): value is Params =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseMessage = (line: string): Params | undefined => {
  try {
    const value: unknown = JSON.parse(line)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** 按行收发的 JSON-RPC；不持有进程，只负责配对请求与答复、分发通知。 */
export class JsonRpcClient {
  private readonly calls = new Map<number, PendingCall>()
  private sequence = 0
  private closed = false

  constructor(
    private readonly peer: {
      jsonrpc?: '2.0'
      write: (line: string) => void
      notified: (method: string, params: Params) => void
      /** 返回要答复的结果；undefined 表示不支持该请求。 */
      requested: (
        method: string,
        params: Params,
        id: string | number,
      ) => Params | Promise<Params> | undefined
    },
  ) {}

  /** timeoutMs 为 0 时一直等到答复或断开。 */
  request(method: string, params: Params, timeoutMs = 0): Promise<unknown> {
    if (this.closed) return Promise.reject(new RpcUnansweredError(method))
    this.sequence += 1
    const id = this.sequence
    return new Promise((resolve, reject) => {
      const timer = armTimeout(
        () => this.take(id)?.reject(new RpcUnansweredError(method)),
        timeoutMs,
      )

      this.calls.set(id, { resolve, reject, timer })
      this.send({ id, method, params })
    })
  }

  notify(method: string, params?: Params): void {
    this.send({ method, params })
  }

  receive(line: string): void {
    const message = parseMessage(line)
    if (!message || this.closed) return
    if (typeof message.method === 'string')
      this.incoming(message.method, message)
    else this.answered(message)
  }

  close(): void {
    this.closed = true
    for (const id of [...this.calls.keys()])
      this.take(id)?.reject(new RpcUnansweredError('连接已断开'))
  }

  private incoming(method: string, message: Params): void {
    if (message.id === undefined)
      return this.peer.notified(
        method,
        isRecord(message.params) ? message.params : {},
      )
    // 不答复会让对方一直等待，因此不支持的请求也必须回一个错误。
    const id = message.id
    if (typeof id !== 'number' && typeof id !== 'string') return

    const result = this.peer.requested(
      method,
      isRecord(message.params) ? message.params : {},
      id,
    )

    if (result instanceof Promise) {
      void result.then(
        (reply) => this.reply(id, method, reply),
        () => this.reply(id, method, undefined),
      )
      return
    }
    this.reply(id, method, result)
  }
  private reply(
    id: string | number,
    method: string,
    result: Params | undefined,
  ) {
    this.send({
      id,
      ...(result
        ? { result }
        : { error: { code: -32601, message: `不支持 ${method}` } }),
    })
  }

  private answered(message: Params): void {
    const call = this.take(Number(message.id))
    if (!call) return
    if (!isRecord(message.error)) return call.resolve(message.result)
    call.reject(
      new RpcRejectedError(
        String(message.error.message ?? ''),
        message.error.code,
      ),
    )
  }

  private take(id: number): PendingCall | undefined {
    const call = this.calls.get(id)
    this.calls.delete(id)
    clearTimeout(call?.timer)
    return call
  }

  private send(message: Params): void {
    if (!this.closed)
      this.peer.write(
        JSON.stringify({ jsonrpc: this.peer.jsonrpc, ...message }),
      )
  }
}
