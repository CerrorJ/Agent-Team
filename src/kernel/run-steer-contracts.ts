import { z } from 'zod'
import { supplementInputSchema } from './task-run-input-contracts.js'

/** 向正在进行的执行插话；送不进去时自动留给下次执行，因此不要求对象版本。 */
export const runSteerCommandSchema = z
  .object({
    type: z.literal('run.steer'),
    runId: z.string().uuid(),
    /** id 由客户端生成；同一 id 重复提交不会再次送入。 */
    message: supplementInputSchema,
  })
  .strict()

export type RunSteer = z.infer<typeof runSteerCommandSchema>
