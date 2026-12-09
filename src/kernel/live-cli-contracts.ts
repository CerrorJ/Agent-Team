import { z } from 'zod'

export const runPreviewSchema = z
  .object({ text: z.string().max(24_000), truncated: z.boolean() })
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
export type CliUsage = NonNullable<z.infer<typeof cliUsageSchema>>
