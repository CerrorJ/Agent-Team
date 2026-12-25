import { z } from 'zod'

const projectText = z.string().trim().max(20_000)

/** 缺省字段保留旧项目原貌；清空团队必须显式传 null，不接受空白 UUID。 */
export const projectSettingsFields = {
  goal: projectText.optional(),
  description: projectText.optional(),
  defaultTeamId: z.string().uuid().nullable().optional(),
}

/** 不选项目直接对话前调用；重复调用返回同一个默认工作目录。 */
export const projectEnsureDefaultCommandSchema = z
  .object({ type: z.literal('project.ensureDefault') })
  .strict()

export const projectConfigureCommandSchema = z
  .object({
    type: z.literal('project.configure'),
    projectId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(200),
    goal: projectText,
    description: projectText,
    defaultTeamId: z.string().uuid().nullable(),
  })
  .strict()

/** 登记时目录的稳定身份；旧项目缺省，由对账命令补齐，不能在执行时静默采信。 */
export const directoryIdentitySchema = z
  .object({
    realPath: z.string().min(1).max(4096),
    device: z.string().regex(/^\d+$/),
    inode: z.string().regex(/^\d+$/),
  })
  .strict()

export type DirectoryIdentity = z.infer<typeof directoryIdentitySchema>

/** 目录身份变化后由所有者重新确认；只更新身份记录，不改登记路径或历史 Run。 */
export const projectConfirmDirectoryCommandSchema = z
  .object({
    type: z.literal('project.confirmDirectory'),
    projectId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    expectedIdentity: directoryIdentitySchema,
  })
  .strict()

export type ProjectConfirmDirectoryCommand = z.infer<
  typeof projectConfirmDirectoryCommandSchema
>

/** Run 只保存业务上下文，不把原仓库路径注入 CLI 提示。 */
export const projectContextSnapshotSchema = z
  .object({
    projectId: z.string().uuid(),
    projectVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(200),
    ...projectSettingsFields,
  })
  .strict()
