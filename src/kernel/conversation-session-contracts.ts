import { z } from 'zod'
import { cliIdSchema } from './product-contracts.js'

const id = z.string().uuid()
const timestamp = z.string().datetime()

/** 最近一次上下文整理；它不是一次执行，不改变任务状态，也不产生交付。 */
export const taskCompactionSchema = z
  .object({
    status: z.enum(['running', 'succeeded', 'skipped', 'failed']),
    /** 被整理的 CLI 会话来自这次执行。 */
    runId: id,
    instructions: z.string().max(2_000).optional(),
    startedAt: timestamp,
    endedAt: timestamp.nullable(),
    code: z.string().max(80).nullable(),
  })
  .strict()

export type TaskCompaction = z.infer<typeof taskCompactionSchema>

export const taskCompactCommandSchema = z
  .object({
    type: z.literal('task.compact'),
    taskId: id,
    expectedVersion: z.number().int().positive(),
    /** 希望保留的重点；Codex 的原生整理不接受要求，会忽略它。 */
    instructions: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict()

/** 两种 CLI 的会话标识都是 UUID；它会进入命令行参数，不接受其他写法。 */
export const historySessionSchema = z
  .object({ id, title: z.string().trim().min(1).max(200) })
  .strict()

export const cliSessionsInputSchema = z
  .object({ projectId: id, cli: cliIdSchema })
  .strict()

export const cliSessionsSchema = z
  .array(
    z
      .object({
        id,
        title: z.string().min(1).max(200),
        updatedAt: timestamp,
        /** 不能续接时说明这段会话绑定的模型服务。 */
        incompatibleProvider: z.string().max(200).optional(),
      })
      .strict(),
  )
  .max(20)

export type HistorySession = z.infer<typeof historySessionSchema>
export type CliSessionsInput = z.infer<typeof cliSessionsInputSchema>
export type CliSessions = z.infer<typeof cliSessionsSchema>
