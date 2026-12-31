import { z } from 'zod'

/** 单个附件上限；内容经进程间消息传送，更大的文件应放进项目目录。 */
export const attachmentByteLimit = 10 * 1024 * 1024
export const attachmentCountLimit = 10

export const attachmentSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(200),
    size: z.number().int().positive().max(attachmentByteLimit),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    kind: z.enum(['image', 'file']),
  })
  .strict()

export const attachmentListSchema = z
  .array(attachmentSchema)
  .max(attachmentCountLimit)

/** 命令只引用已暂存的附件，名称、大小与摘要由内核重新读取。 */
export const attachmentIdsSchema = z
  .array(z.string().uuid())
  .max(attachmentCountLimit)

export const attachmentAddInputSchema = z
  .object({
    name: z.string().trim().min(1).max(500),
    /** Base64 比原文长三分之一。 */
    data: z
      .string()
      .min(1)
      .max(Math.ceil(attachmentByteLimit / 3) * 4),
  })
  .strict()

export type Attachment = z.infer<typeof attachmentSchema>
export type AttachmentAddInput = z.infer<typeof attachmentAddInputSchema>
