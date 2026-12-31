import { z } from 'zod'
import { CLI_IDS } from '../cli/types.js'

const id = z.string().uuid()

/** 新字段允许旧配置缺省；旧Run快照读取时不补写这些字段。 */
export const roleConfigurationFields = {
  slug: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .optional(),
  inputRequirements: z.string().trim().max(20_000).optional(),
  deliveryRequirements: z.string().trim().max(20_000).optional(),
  maxConcurrency: z.number().int().min(1).max(2).optional(),
  /** 同组成员可互相接替；缺省表示单独成组。 */
  group: z.string().trim().max(40).optional(),
}
export const roleReadinessSchema = z
  .object({
    roleId: id,
    roleVersion: z.number().int().positive(),
    version: z.number().int().nonnegative(),
    // draft 与 trial_running 只出现在升级前的记录里，读取时按可用处理。
    state: z.enum(['draft', 'trial_running', 'ready', 'disabled']),
    enabled: z.boolean(),
    latestTrialRunId: id.nullable(),
    failureCode: z.string().nullable(),
    updatedAt: z.string().datetime(),
    // 归档时间；存在即表示角色已被用户删除，不再随配置版本重置。
    archivedAt: z.string().datetime().optional(),
  })
  .strict()

export const roleTrialSchema = z
  .object({
    challenge: id,
    inputFile: z.string().regex(/^[a-z0-9.-]+$/),
    outputFile: z
      .string()
      .regex(/^[a-z0-9.-]+$/)
      .nullable(),
  })
  .strict()

export const roleCommandSchemas = [
  z
    .object({
      type: z.literal('role.copy'),
      sourceRoleId: id,
      expectedSourceVersion: z.number().int().positive(),
      name: z.string().trim().min(1).max(200),
      slug: roleConfigurationFields.slug.unwrap(),
    })
    .strict(),
  z
    .object({
      type: z.literal('role.ensureBuiltin'),
      cli: z.enum(CLI_IDS),
    })
    .strict(),
  z
    .object({
      type: z.literal('role.setEnabled'),
      roleId: id,
      expectedRoleVersion: z.number().int().positive(),
      expectedReadinessVersion: z.number().int().nonnegative(),
      enabled: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('role.archive'),
      roleId: id,
      expectedReadinessVersion: z.number().int().nonnegative(),
    })
    .strict(),
] as const

export type RoleReadiness = z.infer<typeof roleReadinessSchema>
export type RoleTrial = z.infer<typeof roleTrialSchema>
