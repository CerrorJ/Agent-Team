import { z } from 'zod'

const id = z.string().uuid()

/** 恢复的备份中三类旧关联：工作台私聊、角色私聊、项目话题群，分别由所有者确认。 */
export const feishuRestoreTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace') }).strict(),
  z.object({ kind: z.literal('role'), roleId: id }).strict(),
  z.object({ kind: z.literal('project'), projectId: id }).strict(),
])

export const feishuRestoreInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }).strict(),
  z
    .object({
      action: z.literal('confirm'),
      restoreId: id,
      targets: z.array(feishuRestoreTargetSchema).min(1).max(500),
    })
    .strict(),
])

const count = z.number().int().nonnegative()

/** 恢复预览：确认前所有旧关联都不投递；确认后仅续更有回执的旧消息，缺回执的不自动补发。 */
export const feishuRestoreImpactSchema = z
  .object({
    requiresConfirmation: z.boolean(),
    workspace: z.boolean(),
    roles: count,
    projects: count,
    deliveredMessages: count,
    missingReceipts: count,
  })
  .strict()

export const feishuRestoreStatusSchema = z
  .object({
    /** 不是由备份恢复、或恢复时没有旧关联的工作台为 null。 */
    restoreId: id.nullable(),
    backupId: id.nullable(),
    restoredAt: z.string().datetime().nullable(),
    pending: z.array(
      z
        .object({
          target: feishuRestoreTargetSchema,
          name: z.string().max(500),
          deliveredMessages: count,
          missingReceipts: count,
        })
        .strict(),
    ),
  })
  .strict()

export type FeishuRestoreTarget = z.infer<typeof feishuRestoreTargetSchema>
export type FeishuRestoreInput = z.infer<typeof feishuRestoreInputSchema>
export type FeishuRestoreImpact = z.infer<typeof feishuRestoreImpactSchema>
export type FeishuRestoreStatus = z.infer<typeof feishuRestoreStatusSchema>
