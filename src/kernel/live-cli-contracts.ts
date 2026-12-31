import { executionObservationSchema } from './activity-contracts.js'
import { z } from 'zod'

/** 执行中的一个工具步骤；只在内存中保留，执行结束后不再提供。 */
export const runStepSchema = z
  .object({
    id: z.string().min(1).max(200),
    label: z.string().max(80),
    detail: z.string().max(200).optional(),
    state: z.enum(['running', 'done', 'failed']),
  })
  .strict()

export const runPreviewSchema = z
  .object({
    text: z.string().max(24_000),
    truncated: z.boolean(),
    execution: executionObservationSchema.optional(),
    plan: z.array(z.string().max(240)).max(24).optional(),
    diff: z.string().max(12000).optional(),
    workers: z
      .object({
        running: z.number().int().nonnegative(),
        ended: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    steps: z.array(runStepSchema).max(80),
    omittedSteps: z.number().int().nonnegative(),
    contextUsedTokens: z.number().int().nonnegative().optional(),
  })
  .strict()
  .nullable()

export const usageWindowSchema = z
  .object({
    minutes: z.number().int().positive().max(525_600),
    usedPercent: z.number().min(0).max(100),
    resetsAt: z.number().int().positive().max(253_402_300_799).optional(),
  })
  .strict()

export const cliUsageSchema = z
  .object({
    windows: z.array(usageWindowSchema).min(1).max(2),
    observedAt: z.string().datetime(),
  })
  .strict()
  .nullable()

export type RunPreview = NonNullable<z.infer<typeof runPreviewSchema>>
export type RunStep = z.infer<typeof runStepSchema>
export type CliUsage = NonNullable<z.infer<typeof cliUsageSchema>>
