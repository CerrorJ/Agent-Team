import { z } from 'zod'
import { requirementRefSchema } from './product-contracts.js'

export const taskSupplementLimit = 20
export const taskSupplementLength = 1000

const supplementInput = z
  .object({
    id: z.string().uuid(),
    text: z.string().trim().min(1).max(taskSupplementLength),
  })
  .strict()

export const taskSupplementSchema = supplementInput
  .extend({ createdAt: z.string().datetime() })
  .strict()

export const taskUpdateRunInputSchema = z
  .object({
    type: z.literal('task.updateRunInput'),
    taskId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    supplement: supplementInput.optional(),
    modelProfileRef: requirementRefSchema.nullable().optional(),
  })
  .strict()

export type TaskSupplement = z.infer<typeof taskSupplementSchema>
export type TaskUpdateRunInput = z.infer<typeof taskUpdateRunInputSchema>
