import { z } from 'zod'

const id = z.string().uuid()
const path = z.string().min(1).max(4096)

/** 候选目录内的持久回执；与目录改名同时生效，宿主丢失响应后据此判定准备是否完成。 */
export const restoreReceiptSchema = z
  .object({
    format: z.literal('weftpilot-restore-receipt'),
    formatVersion: z.literal(1),
    restoreId: id,
    backupId: id,
    sourceDataDirectory: path,
    targetDirectory: path,
    preparedAt: z.string().datetime(),
  })
  .strict()

export const workspaceRestoreResultSchema = z
  .object({
    id,
    restoreId: id,
    projects: z.number().int().nonnegative(),
    tasks: z.number().int().nonnegative(),
    credentialsIncluded: z.literal(false),
  })
  .strict()

export const workspaceRestoreStatusSchema = z
  .object({
    /** 当前内核是否因已准备的恢复而拒绝写命令；内核重启后总是 false。 */
    frozen: z.boolean(),
    /** 仅当目标目录是由当前数据目录准备的候选时返回。 */
    preparation: z
      .object({
        restoreId: id,
        backupId: id,
        targetDirectory: path,
        preparedAt: z.string().datetime(),
      })
      .strict()
      .nullable(),
  })
  .strict()

export const workspaceRestoreAbortSchema = z
  .object({
    /** 本次调用是否解除了冻结；重复撤销返回 false，仍属成功。 */
    released: z.boolean(),
    frozen: z.literal(false),
    /** kept 表示目录仍在：未要求清理、归属不符、已被内核打开或含有额外文件。 */
    candidate: z.enum(['absent', 'kept', 'removed']),
  })
  .strict()

export type RestoreReceipt = z.infer<typeof restoreReceiptSchema>
export type WorkspaceRestoreResult = z.infer<
  typeof workspaceRestoreResultSchema
>
export type WorkspaceRestoreStatus = z.infer<
  typeof workspaceRestoreStatusSchema
>
export type WorkspaceRestoreAbort = z.infer<typeof workspaceRestoreAbortSchema>
