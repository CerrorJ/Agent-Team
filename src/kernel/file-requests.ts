import { z } from 'zod'
import { attachmentAddInputSchema } from './attachment-contracts.js'
import { requestBase } from './request-base.js'

/** 内核自有目录（隔离目录与附件）的查询和写入，不接受宿主传入任意路径。 */
export const fileRequestSchemas = [
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.projectFiles'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.pullStatus'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.mergePreview'),
      id: z.string().uuid(),
    })
    .strict(),
  z.object({ ...requestBase, method: z.literal('workspace.storage') }).strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.attachment.add'),
      input: attachmentAddInputSchema,
    })
    .strict(),
] as const
