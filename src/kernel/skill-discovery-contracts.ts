import { z } from 'zod'
import {
  skillCommitSchema,
  skillPathSchema,
  skillRepositorySchema,
} from './skill-contracts.js'

/** 与 SKILL.md 的 name 规则一致；不符合的条目即使下载也无法通过校验。 */
const skillSlugSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)

/** 省略关键词时返回当前热门榜，客户端不需要自带目录。 */
export const skillSearchInputSchema = z
  .object({ query: z.string().trim().min(2).max(100).optional() })
  .strict()

export const skillListingSchema = z
  .object({
    repository: skillRepositorySchema,
    name: skillSlugSchema,
    installs: z.number().int().nonnegative(),
  })
  .strict()

export const skillSearchResultSchema = z
  .object({
    skills: z.array(skillListingSchema).max(200),
    /** 目录中有、但不是公共 GitHub 仓库或名称不合规，因此不能安装的数量。 */
    omitted: z.number().int().nonnegative(),
  })
  .strict()

export const skillLocateInputSchema = z
  .object({ repository: skillRepositorySchema, name: skillSlugSchema })
  .strict()

export const skillLocationSchema = z
  .object({
    commit: skillCommitSchema,
    directory: skillPathSchema,
    licensePath: skillPathSchema,
  })
  .strict()

export type SkillSearchInput = z.infer<typeof skillSearchInputSchema>
export type SkillListing = z.infer<typeof skillListingSchema>
export type SkillSearchResult = z.infer<typeof skillSearchResultSchema>
export type SkillLocateInput = z.infer<typeof skillLocateInputSchema>
export type SkillLocation = z.infer<typeof skillLocationSchema>
