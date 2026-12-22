import { z } from 'zod'

/** running 表示可接受新执行；degraded 仍可读取数据并停止在途执行。 */
export const kernelHealthSchema = z
  .object({
    state: z.enum(['running', 'degraded']),
    code: z.literal('SCHEDULER_DEGRADED').optional(),
  })
  .strict()

export type KernelHealth = z.infer<typeof kernelHealthSchema>
