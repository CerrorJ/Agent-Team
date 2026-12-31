import { z } from 'zod'

export const projectFilesSchema = z
  .object({ files: z.array(z.string()).max(30000), truncated: z.boolean() })
  .strict()
export const pullStatusSchema = z
  .object({
    number: z.number().int().positive(),
    url: z
      .string()
      .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/),
    state: z.string(),
    head: z.string().regex(/^[a-f0-9]{40,64}$/),
    checks: z.array(z.object({ name: z.string(), state: z.string() }).strict()),
  })
  .strict()
  .nullable()
const id = z.string().uuid()
const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const previewIdentity = z.object({ head: objectId, tree: objectId }).strict()
export const mergePreviewSchema = previewIdentity
  .extend({
    branch: z.string().min(1).max(1000),
    diff: z.string().max(1000000),
  })
  .strict()
const version = z.number().int().positive()

/** 对话的改动最近一次合并回项目的结果；之后继续执行会产生新交付，需要再次合并。 */
export const taskIntegrationSchema = z
  .object({
    deliveryId: id,
    branch: z.string().min(1).max(1000),
    commit: z.string().regex(/^[a-f0-9]{40,64}$/),
    mergedAt: z.string().datetime(),
  })
  .strict()

/** branch 是所有者确认时看到的当前分支；期间切换过分支就拒绝，不能合到别处。 */
export const deliveryMergeCommandSchema = z
  .object({
    type: z.literal('delivery.merge'),
    preview: previewIdentity.optional(),
    deliveryId: id,
    expectedTaskVersion: version,
    branch: z.string().trim().min(1).max(1000),
  })
  .strict()

export const taskReleaseWorkspaceCommandSchema = z
  .object({
    type: z.literal('task.releaseWorkspace'),
    taskId: id,
    expectedVersion: version,
  })
  .strict()

export const taskRenameCommandSchema = z
  .object({
    type: z.literal('task.rename'),
    taskId: id,
    expectedVersion: version,
    title: z.string().trim().min(1).max(200),
  })
  .strict()

/** 一段对话占用的隔离目录；partial 表示文件过多，只统计了一部分。 */
export const workspaceStorageSchema = z
  .object({
    items: z.array(
      z
        .object({
          taskId: id,
          projectId: id,
          title: z.string(),
          bytes: z.number().int().nonnegative(),
          partial: z.boolean(),
          merged: z.boolean(),
          releasable: z.boolean(),
          lastUsedAt: z.string().datetime(),
        })
        .strict(),
    ),
  })
  .strict()

export type TaskIntegration = z.infer<typeof taskIntegrationSchema>
export type DeliveryMergeCommand = z.infer<typeof deliveryMergeCommandSchema>
export type TaskReleaseWorkspaceCommand = z.infer<
  typeof taskReleaseWorkspaceCommandSchema
>
export type TaskRenameCommand = z.infer<typeof taskRenameCommandSchema>
export type WorkspaceStorage = z.infer<typeof workspaceStorageSchema>
