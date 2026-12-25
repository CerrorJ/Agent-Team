import { z } from 'zod'
import { extractMessageText, parseMentions } from '../im/message-parser.js'
import type { FeishuBinding } from './feishu-contracts.js'

const messageId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/)
  .max(200)

const topicId = messageId.optional().or(z.literal(''))

const eventSchema = z.object({
  app_id: z.string(),
  tenant_key: z.string(),
  sender: z.object({
    sender_type: z.literal('user'),
    sender_id: z.object({ open_id: z.string() }),
  }),
  message: z.object({
    message_id: messageId,
    root_id: topicId,
    thread_id: topicId,
    chat_id: messageId,
    chat_type: z.string(),
    message_type: z.string().max(100),
    content: z.string().max(200_000),
    mentions: z.array(z.unknown()).max(200).optional(),
  }),
})

export interface FeishuMessage {
  messageId: string
  /** 话题的根消息；单独一条消息就是它自己。 */
  rootId: string
  threadId: string | null
  chatId: string
  direct: boolean
  text: string
}

/** 只认已核验的所有者从本应用、本租户发来的消息；其他人和机器人的消息一律忽略，不回应。 */
export const readFeishuMessage = (
  raw: unknown,
  binding: FeishuBinding,
): FeishuMessage | undefined => {
  const parsed = eventSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const { app_id, tenant_key, sender, message } = parsed.data
  if (
    !binding.enabled ||
    app_id !== binding.appId ||
    tenant_key !== binding.tenantKey ||
    sender.sender_id.open_id !== binding.ownerOpenId
  )
    return undefined
  return {
    messageId: message.message_id,
    rootId: message.root_id || message.message_id,
    threadId: message.thread_id || null,
    chatId: message.chat_id,
    direct: message.chat_type === 'p2p',
    text: messageText(message),
  }
}

/** 开头的 @ 只用来叫到机器人，不属于任务内容；正文里提到的人还原成名字。 */
const messageText = (message: {
  message_type: string
  content: string
  mentions?: unknown[] | undefined
}): string => {
  let text: string
  try {
    text = extractMessageText(message.message_type, message.content)
  } catch {
    return ''
  }
  text = text.replace(/^(?:\s*@_user_\d+)+/, '')
  for (const mention of parseMentions(message.mentions))
    text = text.replaceAll(mention.key, `@${mention.name}`)
  return text.trim()
}
