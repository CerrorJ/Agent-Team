import { z } from 'zod'

const tokens = z.number().int().nonnegative().optional()

/** CLI 自己回报的用量；没有回报的项缺省，不估算。上下文两项取最近一次模型调用。 */
export const runUsageSchema = z
  .object({
    totalTokens: tokens,
    inputTokens: tokens,
    outputTokens: tokens,
    cacheReadTokens: tokens,
    cacheCreationTokens: tokens,
    contextUsedTokens: tokens,
    contextWindowTokens: tokens,
  })
  .strict()

export type RunUsage = z.infer<typeof runUsageSchema>
