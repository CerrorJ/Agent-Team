import { z } from 'zod'
import { feishuBindingSchema, feishuStatusSchema } from './feishu-contracts.js'

const id = z.string().uuid()
const base = { projectId: id }
const change = { ...base, version: z.number().int().nonnegative() }
const chatId = feishuBindingSchema.shape.chatId.max(200)
const bot = { ...change, roleId: id, bindingId: id }

export const projectFeishuInputSchema = z.discriminatedUnion('action', [
  z.object({ ...base, action: z.literal('status') }).strict(),
  z.object({ ...bot, action: z.literal('bind'), chatId }).strict(),
  z.object({ ...bot, action: z.literal('create') }).strict(),
  z.object({ ...change, action: z.literal('unbind') }).strict(),
  z.object({ ...change, action: z.literal('reconnect') }).strict(),
  z
    .object({
      ...change,
      action: z.literal('sync'),
      taskIds: z.array(id).min(1).max(500),
    })
    .strict(),
])

export const projectFeishuStatusSchema = z
  .object({
    projectId: id,
    version: z.number().int().nonnegative(),
    group: z
      .object({
        roleId: id,
        chatId,
        name: z.string().max(500),
        state: feishuStatusSchema.shape.state,
        error: z.string().max(100).nullable(),
      })
      .strict()
      .nullable(),
    topics: z.array(
      z
        .object({
          taskId: id,
          messageId: z.string().max(200).nullable(),
          link: z.string().max(2048).nullable(),
          threadId: z.string().max(200).nullable(),
          error: z.string().max(100).nullable(),
        })
        .strict(),
    ),
  })
  .strict()

export type ProjectFeishuInput = z.infer<typeof projectFeishuInputSchema>
export type ProjectFeishuStatus = z.infer<typeof projectFeishuStatusSchema>
