import type { Client } from '@larksuiteoapi/node-sdk'
import { z } from 'zod'
import { feishuBindingSchema, type FeishuBinding } from './feishu-contracts.js'

const message = z.object({
  code: z.literal(0),
  data: z.object({
    message_id: z.string().min(1).max(200),
    message_app_link: z.string().max(2048).optional().catch(undefined),
    thread_id: z.string().max(200).optional(),
  }),
})

const isTopic = (mode?: string, kind?: string) =>
  mode === 'topic' || (mode === 'group' && kind === 'thread')

const verifyGroup = async (
  client: Client,
  bot: FeishuBinding,
  chatId: string,
) => {
  try {
    const result = await client.im.v1.chat.get({ path: { chat_id: chatId } })
    const data = result.data
    if (
      result.code !== 0 ||
      !data ||
      data.external ||
      (data.tenant_key && data.tenant_key !== bot.tenantKey)
    )
      throw new Error()
    if (!isTopic(data.chat_mode, data.group_message_type)) throw new Error()
    return {
      chatId,
      name: z
        .string()
        .max(500)
        .parse(data.name || chatId),
    }
  } catch {
    throw new Error('FEISHU_GROUP_INVALID')
  }
}

export const topicTransport = (client: Client, bot: FeishuBinding) => ({
  verify: (chatId: string) => verifyGroup(client, bot, chatId),
  async create(name: string, uuid: string) {
    try {
      const result = await client.im.v1.chat.create({
        params: { user_id_type: 'open_id', uuid },
        data: {
          name: name.slice(0, 60),
          chat_mode: 'group',
          group_message_type: 'thread',
          chat_type: 'private',
          external: false,
          user_id_list: [bot.ownerOpenId],
        },
      })

      if (result.code !== 0) throw new Error()
      return feishuBindingSchema.shape.chatId.parse(result.data?.chat_id)
    } catch {
      throw new Error('FEISHU_GROUP_UNCERTAIN')
    }
  },
  async publish(input: {
    chatId: string
    root?: string
    content: string
    uuid: string
  }) {
    const data = {
      content: input.content,
      uuid: input.uuid,
      msg_type: 'interactive' as const,
    }

    const result = input.root
      ? await client.im.v1.message.reply({
          path: { message_id: input.root },
          data: { ...data, reply_in_thread: true },
        })
      : await client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { ...data, receive_id: input.chatId },
        })

    const response = message.parse(result).data
    return {
      messageId: response.message_id,
      ...(response.message_app_link ? { link: response.message_app_link } : {}),
      threadId: response.thread_id || null,
    }
  },
})
export type TopicTransport = ReturnType<typeof topicTransport>
