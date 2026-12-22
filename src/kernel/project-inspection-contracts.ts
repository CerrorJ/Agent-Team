import { z } from 'zod'
import { directoryIdentitySchema } from './project-contracts.js'

export const projectInspectionInputSchema = z
  .object({ projectId: z.string().uuid() })
  .strict()
const commit = z.string().regex(/^[a-f0-9]{40,64}$/)

/**
 * 普通文件夹项目当前实际指向的目录；登记为 Git 的项目不返回。
 * changed 必须由所有者用 current 确认后才能执行；unrecorded 为旧项目，仍可执行，确认后获得完整核对。
 */
const directoryInspectionSchema = z.discriminatedUnion('state', [
  z
    .object({
      state: z.enum(['matched', 'unrecorded', 'changed']),
      current: directoryIdentitySchema,
    })
    .strict(),
  z
    .object({
      state: z.literal('unavailable'),
      code: z.string().regex(/^[A-Z_]+$/),
    })
    .strict(),
])

/** 只读瞬时Git快照；不是执行授权或第二份项目/任务状态。 */
export const projectInspectionSchema = z
  .object({
    formatVersion: z.literal(1),
    projectId: z.string().uuid(),
    projectVersion: z.number().int().positive(),
    checkedAt: z.string().datetime(),
    repositoryPath: z.string().min(1).max(4096),
    defaultBranch: z.string().min(1).max(200),
    gitUrl: z.string().max(4096),
    directory: directoryInspectionSchema.optional(),
    git: z.discriminatedUnion('state', [
      z
        .object({
          state: z.literal('verified'),
          dirty: z.boolean(),
          currentBranch: z.string().max(4096).nullable(),
          currentCommit: commit,
          defaultCommit: commit,
        })
        .strict(),
      z
        .object({
          state: z.literal('unavailable'),
          code: z.string().regex(/^[A-Z_]+$/),
        })
        .strict(),
    ]),
  })
  .strict()

export type ProjectInspection = z.infer<typeof projectInspectionSchema>
