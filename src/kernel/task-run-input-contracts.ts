import { z } from 'zod'
import {
  attachmentIdsSchema,
  attachmentListSchema,
} from './attachment-contracts.js'
import { engineModelSchema } from './task-engine-contracts.js'

/** 补充即用户在对话里继续发送的消息，上限只防止单条记录无限增长。 */
export const taskSupplementLimit = 100
export const taskSupplementLength = 4000

const supplementInput = z
  .object({
    id: z.string().uuid(),
    text: z.string().trim().min(1).max(taskSupplementLength),
  })
  .strict()

export const taskSupplementSchema = supplementInput
  .extend({
    createdAt: z.string().datetime(),
    attachments: attachmentListSchema.optional(),
  })
  .strict()

export const taskUpdateRunInputSchema = z
  .object({
    type: z.literal('task.updateRunInput'),
    taskId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    supplement: supplementInput
      .extend({ attachmentIds: attachmentIdsSchema.optional() })
      .strict()
      .optional(),
    /** 只能更换模型与推理强度，CLI 随对话固定；null 表示恢复角色默认。 */
    model: engineModelSchema.nullable().optional(),
  })
  .strict()

export type TaskSupplement = z.infer<typeof taskSupplementSchema>
export type TaskUpdateRunInput = z.infer<typeof taskUpdateRunInputSchema>
