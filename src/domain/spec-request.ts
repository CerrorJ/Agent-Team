import { z } from 'zod'

/** 只接受工作目录内的相对路径，拒绝盘符、UNC 与上级目录。 */
const documentPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(
    (value) =>
      !/^([\\/]|[A-Za-z]:)/.test(value) && !value.split(/[\\/]/).includes('..'),
    '文档路径必须位于当前工作目录内',
  )

/**
 * 与 Agent-Team 的 local 交付一致：一份 Spec 文件加一个实现任务目录。
 * 桌面执行不开放网络，CLI 无法写飞书云文档，因此没有 lark-doc 方式。
 */
export const specRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(80).describe('方案标题'),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe('便于快速了解方案的摘要，完整内容写在文档里'),
    specPath: documentPathSchema.describe(
      '已写入工作目录的 Spec Markdown 文件，填相对路径',
    ),
    ticketsPath: documentPathSchema.describe(
      '实现任务目录的相对路径，目录内至少有一个独立任务的 .md 文件，不能填单个文件',
    ),
  })
  .strict()

export type SpecRequest = z.infer<typeof specRequestSchema>

export const specDocumentSchema = z
  .object({
    path: z.string().min(1).max(500),
    content: z.string().max(200_000),
  })
  .strict()

/** 提交时的文档原文随请求固定保存，用户确认的就是当时看到的内容。 */
export const specPayloadSchema = z
  .object({
    kind: z.literal('spec'),
    ...specRequestSchema.shape,
    spec: specDocumentSchema,
    tickets: z.array(specDocumentSchema).min(1).max(50),
  })
  .strict()

export type SpecPayload = z.infer<typeof specPayloadSchema>

export const specToolDescription = [
  '产品方案写好后，提交它等待用户确认。',
  'specPath 填已存在的 Spec 文件，ticketsPath 填至少包含一个独立任务 .md 文件的目录，都是工作目录内的相对路径。',
  '提交前先澄清需求，确保方案已经可以确认。提交后停止工作，不要实现代码或派活。',
].join('')
