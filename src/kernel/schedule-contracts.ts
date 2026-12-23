import { z } from 'zod'
import { ScheduleRuleSchema } from '../domain/schedule-rule.js'
import { taskEngineSchema } from './task-engine-contracts.js'

const id = z.string().uuid()
const version = z.number().int().positive()
const timestamp = z.string().datetime()

const scheduleTargetSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('role'), roleId: id }).strict(),
  z.object({ type: z.literal('team'), teamId: id }).strict(),
])

const scheduleFields = {
  projectId: id,
  target: scheduleTargetSchema,
  /** 缺省时采用角色或主理人的默认 CLI。 */
  engine: taskEngineSchema.optional(),
  title: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(2_000),
  rule: ScheduleRuleSchema,
}

export const scheduleSchema = z
  .object({
    id,
    /** 只随用户修改递增；每轮执行更新时间不影响正在编辑的表单。 */
    version,
    ...scheduleFields,
    status: z.enum(['active', 'paused', 'completed']),
    /** 执行中为空，本轮结束后再计算下一次。 */
    nextRunAt: timestamp.nullable(),
    lastRunAt: timestamp.nullable(),
    /** 每轮都回到这段对话；为空时下一轮新建。 */
    taskId: id.nullable(),
    /** 由对话创建时记录来源对话；在定时任务页面新建的没有此字段。 */
    sourceTaskId: id.optional(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict()

export const scheduleRunSchema = z
  .object({
    id,
    scheduleId: id,
    scheduledFor: timestamp,
    startedAt: timestamp,
    completedAt: timestamp.nullable(),
    status: z.enum(['running', 'succeeded', 'failed', 'skipped']),
    taskId: id.nullable(),
    runId: id.nullable(),
    /** 失败或跳过的稳定原因码。 */
    code: z.string().max(80).nullable(),
  })
  .strict()

export const scheduleCommandSchemas = [
  z
    .object({
      type: z.literal('schedule.save'),
      id: id.optional(),
      expectedVersion: z.number().int().nonnegative(),
      ...scheduleFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('schedule.setStatus'),
      id,
      expectedVersion: version,
      status: z.enum(['active', 'paused']),
    })
    .strict(),
  z
    .object({
      type: z.literal('schedule.delete'),
      id,
      expectedVersion: version,
    })
    .strict(),
  z.object({ type: z.literal('schedule.run'), id }).strict(),
] as const

export type Schedule = z.infer<typeof scheduleSchema>
export type ScheduleRun = z.infer<typeof scheduleRunSchema>
export type ScheduleCommand = z.infer<(typeof scheduleCommandSchemas)[number]>
