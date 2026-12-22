import { z } from 'zod'

/**
 * 所有者对“待确认”执行的对账决定。内核仍须先核对进程归属证据，
 * 确认只在证据无法判定时补足，不能覆盖“进程仍在运行”的结论。
 */
export const runReconcileCommandSchema = z
  .object({
    type: z.literal('run.reconcile'),
    runId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    confirmation: z.literal('process_ended'),
    note: z.string().trim().max(2_000).optional(),
  })
  .strict()

export type RunReconcileCommand = z.infer<typeof runReconcileCommandSchema>
