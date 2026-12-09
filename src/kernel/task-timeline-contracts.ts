import { z } from 'zod'
import { runSchema, runStatusSchema } from './business-contracts.js'
import { cliIdSchema } from './product-contracts.js'

const id = z.string().uuid()
const cursor = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
export const taskTimelinePageSize = 24

export const taskTimelineInputSchema = z
  .object({ taskId: id, before: cursor.optional() })
  .strict()

const actor = z.object({ name: z.string(), cli: cliIdSchema }).strict()

const base = {
  sequence: cursor,
  taskId: id,
  occurredAt: z.string().datetime(),
}

const run = { runId: id, actor }

export const taskTimelineEventSchema = z.discriminatedUnion('kind', [
  z.object({ ...base, kind: z.literal('task_created') }).strict(),
  z
    .object({
      ...base,
      ...run,
      kind: z.literal('run_state'),
      status: runStatusSchema,
      processState: runSchema.shape.processState,
    })
    .strict(),
  z
    .object({
      ...base,
      ...run,
      kind: z.literal('activity'),
      label: z.string().max(200),
    })
    .strict(),
  z.object({ ...base, kind: z.literal('delivery') }).strict(),
  z
    .object({
      ...base,
      kind: z.literal('review'),
      decision: z.enum(['accepted', 'returned']),
    })
    .strict(),
  z
    .object({
      ...base,
      ...run,
      kind: z.literal('inputs_applied'),
      deliveryIds: z.array(id).min(1).max(144),
    })
    .strict(),
])

export const taskTimelinePageSchema = z
  .object({
    events: z.array(taskTimelineEventSchema).max(taskTimelinePageSize),
    nextBefore: cursor.nullable(),
  })
  .strict()

export type TaskTimelineInput = z.infer<typeof taskTimelineInputSchema>
export type TaskTimelineEvent = z.infer<typeof taskTimelineEventSchema>
export type TaskTimelinePage = z.infer<typeof taskTimelinePageSchema>
