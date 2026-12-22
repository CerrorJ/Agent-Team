import { z } from 'zod'
import { requestBase } from './request-base.js'
import { feishuRestoreInputSchema } from './feishu-restore-contracts.js'

const directory = z.string().min(1).max(4096)

/** 备份、恢复与候选内核激活；路径只由可信宿主提供，渲染层不能直接调用。 */
export const maintenanceRequestSchemas = [
  /** 解除静默启动；须在宿主切换数据指针之后调用，重复调用返回同一结果。 */
  z.object({ ...requestBase, method: z.literal('kernel.activate') }).strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.backup'),
      backupId: z.string().uuid(),
      targetDirectory: directory,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.backup.inspect'),
      backupDirectory: directory,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.restore'),
      /** 宿主预先生成，响应丢失后仍可凭它查询和撤销；缺省时由内核生成。 */
      restoreId: z.string().uuid().optional(),
      expectedManifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
      backupDirectory: directory,
      targetDirectory: directory,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.restore.status'),
      targetDirectory: directory,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.restore.abort'),
      targetDirectory: directory,
      restoreId: z.string().uuid().optional(),
      /** 缺省保留候选目录；为 true 时仍须通过归属校验才会清理。 */
      discardCandidate: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.restore'),
      input: feishuRestoreInputSchema,
    })
    .strict(),
] as const
