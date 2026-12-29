import { z } from 'zod'

export const activitySchema = z
  .object({
    runId: z.string().uuid(),
    label: z.string(),
    /** 命令、文件或查询摘要；已隐去常见密钥写法，旧记录没有此字段。 */
    detail: z.string().max(500).optional(),
    occurredAt: z.string().datetime(),
    sequence: z.number().int(),
  })
  .strict()

export type Activity = z.infer<typeof activitySchema>
