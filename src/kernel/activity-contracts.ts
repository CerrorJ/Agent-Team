import { z } from 'zod'

const ms = z.number().int().nonnegative().optional()
export const executionObservationSchema = z
  .object({
    mode: z.enum(['app-server', 'stream-json', 'acp', 'once']),
    resumed: z.boolean(),
    threadEffort: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,31}$/)
      .optional(),
    model: z.string().max(200).optional(),
    source: z.enum(['reported', 'configured']).optional(),
    fallback: z.string().max(64).optional(),
    toolLoadMs: ms,
    missingFiles: z.array(z.string().max(64)).max(6).optional(),
    spawnMs: ms,
    handshakeMs: ms,
    sessionMs: ms,
    firstTextMs: ms,
    firstToolMs: ms,
    totalMs: ms,
  })
  .strict()
export type ExecutionObservation = z.infer<typeof executionObservationSchema>
export const activitySchema = z
  .object({
    runId: z.string().uuid(),
    label: z.string(),
    execution: executionObservationSchema.optional(),
    /** 命令、文件或查询摘要；已隐去常见密钥写法，旧记录没有此字段。 */
    detail: z.string().max(500).optional(),
    occurredAt: z.string().datetime(),
    sequence: z.number().int(),
  })
  .strict()

export type Activity = z.infer<typeof activitySchema>
