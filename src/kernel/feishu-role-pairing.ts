import * as Lark from '@larksuiteoapi/node-sdk'
import { randomInt, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { KernelRequest } from './protocol.js'
import { createFeishuHttp } from './feishu-http.js'
import { feishuAppIdSchema } from './feishu-contracts.js'

const identitySchema = z.object({
  appId: feishuAppIdSchema,
  ownerOpenId: z
    .string()
    .regex(/^ou_[a-zA-Z0-9_-]+$/)
    .max(200),
  secret: z.string().min(1).max(16384),
})

const eventSchema = z.object({
  sender: z.object({
    sender_type: z.literal('user'),
    sender_id: z.object({ open_id: z.string() }),
    tenant_key: z.string().min(1).max(200).optional(),
  }),
  tenant_key: z.string().min(1).max(200).optional(),
  message: z.object({
    chat_type: z.literal('p2p'),
    message_type: z.literal('text'),
    chat_id: z
      .string()
      .regex(/^oc_[a-zA-Z0-9_-]+$/)
      .max(200),
    content: z.string().max(4096),
  }),
})

/** 只接受授权人亲自从私聊发送的本次验证码。不会将任意群消息变成角色的通知目标。 */
export const readPairingMessage = (
  raw: unknown,
  owner: string,
  code: string,
) => {
  const parsed = eventSchema.safeParse(raw)
  if (!parsed.success) return
  const event = parsed.data
  if (event.sender.sender_id.open_id !== owner) return
  const tenantKey = event.sender.tenant_key ?? event.tenant_key
  if (!tenantKey) return
  try {
    const content = z
      .object({ text: z.string() })
      .parse(JSON.parse(event.message.content))

    if (content.text.trim() === code)
      return { tenantKey, chatId: event.message.chat_id }
  } catch {
    // SDK 保留原始正文，非法消息不参与关联。
  }
}

const logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
}

const lifetime = 5 * 60_000
type Identity = z.infer<typeof identitySchema>
type Confirmed = NonNullable<ReturnType<typeof readPairingMessage>>
interface Attempt {
  id: string
  signal: AbortController
  timeout: ReturnType<typeof setTimeout>
  code: string
  url?: string
  identity?: Identity
  ready?: boolean
  verified?: Confirmed
  socket?: Lark.WSClient
  failed?: boolean
  expired?: boolean
}
export class FeishuRolePairing {
  private attempt: Attempt | undefined

  dispatch(request: KernelRequest): unknown {
    switch (request.method) {
      case 'feishu.pair.start':
        return this.start(request.name)
      case 'feishu.pair.status':
        return this.status(request.id)
      case 'feishu.pair.credentials':
        return this.credentials(request.id)
      case 'feishu.pair.cancel':
        return this.cancel(request.id)
      default:
        throw new Error('VALIDATION_FAILED')
    }
  }

  start(name: string) {
    this.close()

    const attempt: Attempt = {
      id: randomUUID(),
      signal: new AbortController(),
      code: String(randomInt(100000, 1000000)),
      timeout: setTimeout(() => this.expire(), lifetime),
    }

    this.attempt = attempt
    void this.register(attempt, name).catch(() => {
      this.fail(attempt)
    })
    return { id: attempt.id }
  }

  status(id: string) {
    const attempt = this.get(id)
    if (attempt.expired) return { phase: 'expired' }
    if (attempt.failed) return { phase: 'failed' }
    if (attempt.verified) return { phase: 'verified' }
    if (attempt.identity && attempt.ready)
      return {
        phase: 'message',
        code: attempt.code,
        appId: attempt.identity.appId,
      }
    return attempt.url
      ? { phase: 'authorize', url: attempt.url }
      : { phase: 'starting' }
  }

  /** 仅桌面宿主使用；渲染层只查询公开阶段并传回一次性票据。 */
  credentials(id: string) {
    const attempt = this.get(id)
    if (
      !attempt.verified ||
      !attempt.identity ||
      attempt.expired ||
      attempt.failed
    )
      throw new Error('FEISHU_PAIR_NOT_READY')
    return { ...attempt.identity, ...attempt.verified }
  }

  cancel(id: string) {
    if (this.attempt?.id === id) this.close()
  }

  close(): void {
    if (this.attempt) this.release(this.attempt)
    this.attempt = undefined
  }

  private async register(attempt: Attempt, name: string): Promise<void> {
    const result = await Lark.registerApp({
      source: 'Linepin',
      createOnly: true,
      signal: attempt.signal.signal,
      appPreset: { name },
      addons: {
        preset: false,
        scopes: {
          tenant: botPermissions,
        },
        events: { items: { tenant: ['im.message.receive_v1'] } },
        callbacks: { items: ['card.action.trigger'] },
      },
      onQRCodeReady: ({ url }) => {
        if (this.current(attempt)) attempt.url = url
      },
    })

    if (!this.current(attempt)) return
    if (result.user_info?.tenant_brand === 'lark')
      throw new Error('FEISHU_PAIR_NOT_READY')

    const identity = identitySchema.parse({
      appId: result.client_id,
      ownerOpenId: result.user_info?.open_id,
      secret: result.client_secret,
    })

    const socket = new Lark.WSClient({
      appId: identity.appId,
      appSecret: identity.secret,
      logger,
      httpInstance: createFeishuHttp(),
      handshakeTimeoutMs: 15_000,
      onReady: () => {
        if (this.current(attempt)) attempt.ready = true
      },
      onError: () => this.fail(attempt),
    })

    attempt.socket = socket
    attempt.identity = identity
    delete attempt.url

    const dispatcher = new Lark.EventDispatcher({ logger }).register({
      'im.message.receive_v1': (event: unknown) =>
        this.onMessage(attempt, identity, event),
    })

    await socket.start({ eventDispatcher: dispatcher })
  }

  private onMessage(
    attempt: Attempt,
    identity: Identity,
    event: unknown,
  ): void {
    if (!this.current(attempt) || attempt.verified) return
    const paired = readPairingMessage(event, identity.ownerOpenId, attempt.code)
    if (!paired) return
    attempt.verified = paired
    attempt.socket?.close({ force: true })
    delete attempt.socket
  }

  private current(attempt: Attempt): boolean {
    return this.attempt === attempt && !attempt.signal.signal.aborted
  }

  private fail(attempt: Attempt): void {
    if (!this.current(attempt) || attempt.verified) return
    attempt.failed = true
    this.release(attempt)
  }

  private get(id: string): Attempt {
    if (this.attempt?.id !== id) throw new Error('FEISHU_PAIR_NOT_READY')
    return this.attempt
  }

  private expire(): void {
    if (!this.attempt) return
    this.attempt.expired = true
    this.release(this.attempt)
  }

  private release(attempt: Attempt): void {
    clearTimeout(attempt.timeout)
    attempt.signal.abort()
    attempt.socket?.close({ force: true })
    delete attempt.identity
    delete attempt.url
  }
}

const botPermissions = [
  'im:message:send_as_bot',
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:chat:readonly',
  'im:chat:create',
]
