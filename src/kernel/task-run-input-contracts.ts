import { z } from 'zod'
import { engineModelSchema } from './task-engine-contracts.js'

/** 补充即用户在对话里继续发送的消息，上限只防止单条记录无限增长。 */
export const taskSupplementLimit = 100
export const taskSupplementLength = 4000

export const supplementInputSchema = z
  .object({
    id: z.string().uuid(),
    text: z.string().trim().min(1).max(taskSupplementLength),
  })
  .strict()

/**
 * 执行中插话的送达情况；没有此字段的消息只随下次执行带上。
 * pending 已保存待送入；sending 正在送入；delivered 已写入 CLI 会话；
 * deferred 确定没有送入，留给下次执行；uncertain 无法确认，下次执行会带上并注明。
 */
export const supplementDeliverySchema = z
  .object({
    runId: z.string().uuid(),
    state: z.enum(['pending', 'sending', 'delivered', 'deferred', 'uncertain']),
    updatedAt: z.string().datetime(),
  })
  .strict()

export const taskSupplementSchema = supplementInputSchema
  .extend({
    createdAt: z.string().datetime(),
    delivery: supplementDeliverySchema.optional(),
  })
  .strict()

export const taskUpdateRunInputSchema = z
  .object({
    type: z.literal('task.updateRunInput'),
    taskId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    supplement: supplementInputSchema.optional(),
    /** 只能更换模型与推理强度，CLI 随对话固定；null 表示恢复角色默认。 */
    model: engineModelSchema.nullable().optional(),
  })
  .strict()

export type SupplementInput = z.infer<typeof supplementInputSchema>
export type TaskSupplement = z.infer<typeof taskSupplementSchema>
export type SupplementDelivery = z.infer<typeof supplementDeliverySchema>
export type SupplementDeliveryState = SupplementDelivery['state']
export type TaskUpdateRunInput = z.infer<typeof taskUpdateRunInputSchema>
