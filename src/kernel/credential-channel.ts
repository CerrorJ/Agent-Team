import { randomUUID } from 'node:crypto'
import {
  credentialBindingSchema,
  credentialResponseSchema,
  feishuCredentialError,
  hostCredentialBindingSchema,
  type HostCredentialBinding,
  type CredentialResolver,
} from './credential-contracts.js'
import { feishuCredentialBindingSchema } from './feishu-contracts.js'
import type { FeishuCredentialResolver } from './feishu-runtime.js'

const concurrentLimit = 8
const queueLimit = 64
const responseTimeoutMs = 10_000
const queueTimeoutMs = 30_000

interface Ticket {
  binding: HostCredentialBinding
  resolve: (value: string) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

/**
 * 仅供内核和可信宿主使用的短期通道；没有读取凭据的渲染进程接口。
 * 同时在途的请求有上限，其余先进先出排队；应答时限从真正发给宿主时起算，
 * 排队过久或队列已满报告过载，不能冒充凭据缺失。
 */
export class CredentialChannel {
  private readonly pending = new Map<string, Ticket>()
  private readonly queue: Ticket[] = []
  constructor(private readonly send: (value: unknown) => void) {}

  readonly resolve: CredentialResolver = (binding) =>
    this.request(credentialBindingSchema.parse(binding))
  readonly resolveFeishu: FeishuCredentialResolver = async (binding) => {
    try {
      return await this.request(feishuCredentialBindingSchema.parse(binding))
    } catch (error) {
      throw feishuCredentialError(error)
    }
  }

  private readonly request = async (
    binding: HostCredentialBinding,
  ): Promise<string> => {
    const validated = hostCredentialBindingSchema.parse(binding)
    return new Promise<string>((resolve, reject) => {
      const ticket: Ticket = { binding: validated, resolve, reject }
      if (this.pending.size < concurrentLimit) this.dispatch(ticket)
      else this.enqueue(ticket)
    })
  }

  private enqueue(ticket: Ticket): void {
    if (this.queue.length >= queueLimit) {
      ticket.reject(new Error('CREDENTIAL_CHANNEL_BUSY'))
      return
    }
    ticket.timer = setTimeout(() => {
      this.queue.splice(this.queue.indexOf(ticket), 1)
      ticket.reject(new Error('CREDENTIAL_CHANNEL_BUSY'))
    }, queueTimeoutMs)
    this.queue.push(ticket)
  }

  private dispatch(ticket: Ticket): void {
    const id = randomUUID()
    clearTimeout(ticket.timer)
    ticket.timer = setTimeout(() => this.settle(id, null), responseTimeoutMs)
    this.pending.set(id, ticket)
    try {
      this.send({
        protocolVersion: 1,
        kind: 'host.credential.request',
        id,
        binding: ticket.binding,
      })
    } catch {
      this.settle(id, null)
    }
  }

  /** 每个请求只结算一次；超时后迟到的回应找不到编号，不会影响后来的请求。 */
  private settle(id: string, value: string | null): void {
    const ticket = this.pending.get(id)
    if (!ticket) return
    this.pending.delete(id)
    clearTimeout(ticket.timer)
    if (value) ticket.resolve(value)
    else ticket.reject(new Error('MODEL_CREDENTIAL_REQUIRED'))
    const next = this.queue.shift()
    if (next) this.dispatch(next)
  }

  receive(input: unknown): boolean {
    const parsed = credentialResponseSchema.safeParse(input)
    if (!parsed.success)
      return (
        typeof input === 'object' &&
        input !== null &&
        'kind' in input &&
        input.kind === 'host.credential.result'
      )
    this.settle(parsed.data.id, parsed.data.value)
    return true
  }
}
