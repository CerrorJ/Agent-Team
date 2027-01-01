import { nativeResolveSchema } from './native-request-contracts.js'
import { z } from 'zod'
import {
  projectSettingsFields,
  projectConfigureCommandSchema,
  projectConfirmDirectoryCommandSchema,
  projectEnsureDefaultCommandSchema,
} from './project-contracts.js'
import { runReconcileCommandSchema } from './run-reconcile-contracts.js'
import { configurationFingerprintSchema } from './preflight-fingerprint.js'
import { teamCommandSchemas } from './team-contracts.js'
import { cliIdSchema, requirementRefSchema } from './product-contracts.js'
import { productCommandSchemas } from './product-command-contracts.js'
import {
  roleCommandSchemas,
  roleConfigurationFields,
} from './role-contracts.js'
import { taskEngineSchema } from './task-engine-contracts.js'
import { humanCommandSchemas } from './human-contracts.js'
import {
  feishuCommandSchema,
  roleFeishuInputSchema,
} from './feishu-contracts.js'
import { skillCommandSchemas, skillReferenceSchema } from './skill-contracts.js'
import { runSteerCommandSchema } from './run-steer-contracts.js'
import { taskUpdateRunInputSchema } from './task-run-input-contracts.js'
import {
  historySessionSchema,
  taskCompactCommandSchema,
} from './conversation-session-contracts.js'
import {
  deliveryMergeCommandSchema,
  taskReleaseWorkspaceCommandSchema,
  taskRenameCommandSchema,
} from './integration-contracts.js'
import { attachmentIdsSchema } from './attachment-contracts.js'
import { scheduleCommandSchemas } from './schedule-contracts.js'

export * from './workspace-objects.js'

const id = z.string().uuid()
const shortText = z.string().trim().min(1).max(200)
const longText = z.string().trim().min(1).max(20_000)
const version = z.number().int().positive()

export const businessCommandSchema = z.discriminatedUnion('type', [
  ...humanCommandSchemas,
  ...teamCommandSchemas,
  ...scheduleCommandSchemas,
  taskUpdateRunInputSchema,
  nativeResolveSchema,
  runSteerCommandSchema,
  projectConfigureCommandSchema,
  projectEnsureDefaultCommandSchema,
  projectConfirmDirectoryCommandSchema,
  runReconcileCommandSchema,
  deliveryMergeCommandSchema,
  taskReleaseWorkspaceCommandSchema,
  taskRenameCommandSchema,
  z
    .object({
      type: z.literal('project.create'),
      name: shortText,
      repositoryPath: z.string().min(1).max(4096),
      defaultBranch: shortText,
      ...projectSettingsFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('role.save'),
      id: id.optional(),
      expectedVersion: z.number().int().nonnegative(),
      name: shortText,
      responsibility: longText,
      ...roleConfigurationFields,
      feishu: roleFeishuInputSchema.nullable().optional(),
      cli: cliIdSchema.optional(),
      modelProfileId: id.nullable().optional(),
      modelProfileRef: requirementRefSchema.nullable().optional(),
      model: z.string().trim().max(200),
      permission: z.enum(['read-only', 'workspace-write']),
      skills: z.array(skillReferenceSchema).max(12).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('task.create'),
      projectId: id,
      roleId: id,
      title: shortText,
      goal: longText,
      acceptanceCriteria: longText,
      requirementRef: requirementRefSchema.nullable().optional(),
      engine: taskEngineSchema.optional(),
      historySession: historySessionSchema.optional(),
      attachmentIds: attachmentIdsSchema.optional(),
    })
    .strict(),
  taskCompactCommandSchema,
  z
    .object({
      type: z.literal('task.archive'),
      taskId: id,
      expectedVersion: version,
    })
    .strict(),
  z
    .object({
      type: z.literal('run.start'),
      taskId: id,
      expectedVersion: version,
      expectedConfigurationFingerprint:
        configurationFingerprintSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('run.retry'),
      runId: id,
      expectedVersion: version,
      expectedConfigurationFingerprint:
        configurationFingerprintSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('run.stop'),
      runId: id,
      expectedVersion: version,
    })
    .strict(),
  z
    .object({
      type: z.literal('delivery.accept'),
      deliveryId: id,
      expectedTaskVersion: version,
      decision: z.enum(['accepted', 'returned']),
      reason: z.string().trim().max(20_000),
    })
    .strict(),
  ...productCommandSchemas,
  ...roleCommandSchemas,
  feishuCommandSchema,
  ...skillCommandSchemas,
])

export type BusinessCommand = z.infer<typeof businessCommandSchema>
