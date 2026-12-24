import {
  topicTransport,
  type TopicTransport,
} from './project-feishu-transport.js'
import * as Lark from '@larksuiteoapi/node-sdk'
import { createFeishuHttp } from './feishu-http.js'
import {
  failureKindOfCode,
  FeishuTransportError,
  toTransportError,
} from './feishu-delivery-errors.js'
import { z } from 'zod'
import type { FeishuBinding } from './feishu-contracts.js'

/** 话题里的消息必须回到同一话题，普通私聊则直接引用原消息。 */
export interface FeishuReplyTarget {
  messageId: string
  inThread: boolean
}

export interface FeishuTransport {
  topics?: TopicTransport
  start(): Promise<void>
  close(): void
  state():
    'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'failed'
  send(input: {
    chatId: string
    content: string
    uuid: string
    replyTo?: FeishuReplyTarget | undefined
  }): Promise<string>
  /** 用一句话回复用户的消息，说明为什么没有开始执行。 */
  reply?(
    input: FeishuReplyTarget & { text: string; uuid: string },
  ): Promise<void>
  update(input: { messageId: string; content: string }): Promise<void>
}
export type FeishuTransportFactory = (options: {
  binding: FeishuBinding
  secret: string
  onAction: (raw: unknown) => unknown
  onMessage?: (raw: unknown) => void
}) => FeishuTransport

/** 独立于旧飞书入口的新渠道；使用 SDK 认证长连接，禁止接收公开的未认证回调。 */
export const createFeishuTransport: FeishuTransportFactory = (options) => {
  // SDK 异常可能包含请求头或 secret；不将其日志直接发送到桌面/运行日志。
  const logger = silentLogger

  const parameters = {
    appId: options.binding.appId,
    appSecret: options.secret,
    logger,
    httpInstance: createFeishuHttp(),
  }

  const client = new Lark.Client(parameters)

  const dispatcher = new Lark.EventDispatcher({ logger }).register({
    'card.action.trigger': (raw: unknown) => options.onAction(raw),
    'im.message.receive_v1': (raw: unknown) => options.onMessage?.(raw),
  })

  const ws = new Lark.WSClient({
    ...parameters,
    handshakeTimeoutMs: 15_000,
    wsConfig: { pingTimeout: 15 },
  })

  return {
    topics: topicTransport(client, options.binding),
    start: () => ws.start({ eventDispatcher: dispatcher }),
    close: () => ws.close({ force: true }),
    state: () => {
      const state = ws.getConnectionStatus().state
      return state === 'idle' ? 'disconnected' : state
    },
    ...messageTransport(client),
  }
}

/** 单聊卡片的发送与更新；失败只以分类形式离开传输层。 */
export const messageTransport = (
  client: Lark.Client,
): Pick<FeishuTransport, 'send' | 'update' | 'reply'> => ({
  send: async (input) => {
    const data = {
      content: input.content,
      msg_type: 'interactive' as const,
      uuid: input.uuid,
    }

    const request = input.replyTo
      ? client.im.v1.message.reply({
          path: { message_id: input.replyTo.messageId },
          data: { ...data, reply_in_thread: input.replyTo.inThread },
        })
      : client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { ...data, receive_id: input.chatId },
        })

    const result = await request.catch(rethrow)

    assertAccepted(result)
    return messageId(result)
  },
  reply: async (input) => {
    const result = await client.im.v1.message
      .reply({
        path: { message_id: input.messageId },
        data: {
          content: JSON.stringify({ text: input.text }),
          msg_type: 'text',
          uuid: input.uuid,
          reply_in_thread: input.inThread,
        },
      })
      .catch(rethrow)

    assertAccepted(result)
  },
  update: async (input) => {
    const result = await client.im.v1.message
      .patch({
        path: { message_id: input.messageId },
        data: { content: input.content },
      })
      .catch(rethrow)

    assertAccepted(result)
  },
})

const rethrow = (error: unknown): never => {
  throw toTransportError(error)
}

const assertAccepted = (result: { code?: number | undefined }): void => {
  if (result.code !== 0)
    throw new FeishuTransportError(failureKindOfCode(result.code ?? -1))
}

const messageId = (response: unknown): string => {
  const parsed = z
    .object({
      code: z.literal(0),
      data: z.object({ message_id: z.string().min(1).max(200) }),
    })
    .safeParse(response)

  if (!parsed.success) throw new FeishuTransportError('transient')
  return parsed.data.data.message_id
}

const silentLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
}
