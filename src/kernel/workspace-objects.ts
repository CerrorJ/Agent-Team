import { z } from 'zod'
import {
  teamCollaborationSchema,
  teamDispatchRecordSchema,
} from './team-contracts.js'
import {
  projectSettingsFields,
  directoryIdentitySchema,
  projectContextSnapshotSchema,
} from './project-contracts.js'
import {
  cliIdSchema,
  modelProfileSchema,
  reasoningEffortSchema,
  requirementVersionSchema,
  requirementRefSchema,
  teamVersionSchema,
} from './product-contracts.js'
import { roleTrialSchema, roleConfigurationFields } from './role-contracts.js'
import { runUsageSchema } from './run-usage-contracts.js'
import { taskEngineSchema } from './task-engine-contracts.js'
import {
  historySessionSchema,
  taskCompactionSchema,
} from './conversation-session-contracts.js'
import { taskIntegrationSchema } from './integration-contracts.js'
import { attachmentListSchema } from './attachment-contracts.js'
import { runToolSchema } from '../domain/run-tools.js'
import { feishuBindingSchema } from './feishu-contracts.js'
import { skillReferenceSchema } from './skill-contracts.js'
import {
  taskSupplementLimit,
  taskSupplementSchema,
} from './task-run-input-contracts.js'

const id = z.string().uuid()
const shortText = z.string().trim().min(1).max(200)
const longText = z.string().trim().min(1).max(20_000)
const version = z.number().int().positive()

export const projectSchema = z
  .object({
    id,
    version,
    name: shortText,
    repositoryPath: z.string().min(1).max(4096),
    ...projectSettingsFields,
    /** 不选项目的对话所用的默认工作目录，由内核建立，全库至多一个。 */
    isDefault: z.literal(true).optional(),
    gitUrl: z.string().max(4096),
    gitAtRegistration: z.boolean().optional(),
    directoryIdentity: directoryIdentitySchema.optional(),
    defaultBranch: shortText,
    createdAt: z.string().datetime(),
  })
  .strict()

export const roleVersionSchema = z
  .object({
    id,
    version,
    name: shortText,
    responsibility: longText,
    ...roleConfigurationFields,
    feishuBinding: feishuBindingSchema.nullable().optional(),
    /** 内置执行者对应的 CLI；缺省为普通角色。旧数据与旧 Run 快照不含此字段。 */
    builtin: cliIdSchema.optional(),
    /** 可选的默认 CLI；角色不绑定引擎，对话创建时可另选。 */
    cli: cliIdSchema.optional(),
    modelProfileSnapshot: modelProfileSchema.nullable().optional(),
    model: z.string().trim().max(200),
    permission: z.enum(['read-only', 'workspace-write']),
    skills: z.array(skillReferenceSchema).max(12),
    createdAt: z.string().datetime(),
  })
  .strict()

/** Run 固定的角色快照始终带有实际使用的 CLI，与存储的角色配置分开。 */
export const runRoleSchema = roleVersionSchema.extend({ cli: cliIdSchema })

export const taskSchema = z
  .object({
    id,
    version,
    projectId: id,
    roleId: id,
    title: shortText,
    goal: longText,
    acceptanceCriteria: longText,
    requirementRef: requirementRefSchema.nullable().optional(),
    supplements: z
      .array(taskSupplementSchema)
      .max(taskSupplementLimit)
      .optional(),
    /** 旧对话的模型选择，只读兼容；新选择写入 engine。 */
    runModelProfileRef: requirementRefSchema.nullable().optional(),
    engine: taskEngineSchema.optional(),
    purpose: z.enum(['task', 'role_trial', 'team_parent']).optional(),
    parentTaskId: id.nullable().optional(),
    dependencyTaskIds: z.array(id).max(12).optional(),
    teamSnapshot: teamVersionSchema.nullable().optional(),
    /** 存在即为主理人自主协作的团队对话；缺省的 team_parent 是升级前的固定分工任务。 */
    collaboration: teamCollaborationSchema.optional(),
    dispatch: teamDispatchRecordSchema.optional(),
    /** 从用户此前的 CLI 会话继续；只在首次执行时接上。 */
    historySession: historySessionSchema.optional(),
    compaction: taskCompactionSchema.optional(),
    /** 随首条消息提供的附件；后续消息的附件在 supplements 中。 */
    attachments: attachmentListSchema.optional(),
    integration: taskIntegrationSchema.optional(),
    /** 隔离目录已清理、内容留在执行分支；再次执行时重建并清除。 */
    workspaceReleasedAt: z.string().datetime().optional(),
    status: z.enum(['ready', 'in_progress', 'in_review', 'done']),
    createdAt: z.string().datetime(),
    archivedAt: z.string().datetime().optional(),
  })
  .strict()

export const runStatusSchema = z.enum([
  'queued',
  'preparing',
  'running',
  'waiting_input',
  'waiting_approval',
  'waiting_team',
  'stopping',
  'stopped',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
])

export const runSchema = z
  .object({
    id,
    version,
    taskId: id,
    projectId: id,
    attempt: version,
    retryOfRunId: id.nullable(),
    status: runStatusSchema,
    roleSnapshot: runRoleSchema,
    nativeApproval: z.literal(true).optional(),
    claudeTools: z.literal(true).optional(),
    reasoningEffort: reasoningEffortSchema.optional(),
    // 共享目录与试运行空目录没有Git基线，记录为空字符串。
    baselineCommit: z.string().regex(/^([a-f0-9]{40,64})?$/),
    acceptanceSnapshot: longText,
    goalSnapshot: longText,
    supplementSnapshot: z
      .array(taskSupplementSchema)
      .max(taskSupplementLimit)
      .optional(),
    attachmentSnapshot: attachmentListSchema.optional(),
    feedbackSnapshot: z.string().max(20_000).default(''),
    waitingReason: z
      .enum([
        'uncertain_project',
        'dependency_acceptance',
        'project_busy',
        'role_busy',
        'capacity',
      ])
      .optional(),
    inputDeliveryIds: z.array(id).max(144).optional(),
    inputTree: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .optional(),
    requirementSnapshot: requirementVersionSchema.nullable().optional(),
    projectContextSnapshot: projectContextSnapshotSchema.optional(),
    purpose: z.enum(['task', 'role_trial']).optional(),
    trial: roleTrialSchema.nullable().optional(),
    /** 缺省为isolated，兼容旧Run；shared直接在普通文件夹项目执行。 */
    workspaceMode: z.enum(['isolated', 'shared', 'scratch']).optional(),
    executionBranch: z.string(),
    workDirectory: z.string(),
    /** 仅主理人的执行有此字段：本次对话中已发生的派活与交回次数。 */
    teamRound: z.number().int().nonnegative().optional(),
    /** 建立执行时固定的应用工具；缺省为升级前的执行，不提供这些工具。 */
    appTools: z.array(runToolSchema).max(8).optional(),
    /** 产品方案漏交或不合规时已带原因纠正过一次。 */
    specCorrected: z.boolean().optional(),
    /** 本次执行中由系统即时处理并交回的应用请求次数。 */
    toolRounds: z.number().int().nonnegative().optional(),
    /** 同一对话的后续执行：沿用 workspaceRunId 建立的目录与分支；sessionId 为空时开新 CLI 会话。 */
    resume: z
      .object({
        sourceRunId: id,
        workspaceRunId: id,
        sessionId: z.string().min(1).max(200).nullable(),
      })
      .strict()
      .optional(),
    /** 首次执行接上的历史 CLI 会话。 */
    historySessionId: id.optional(),
    usage: runUsageSchema.optional(),
    /** 由定时任务发起时记录计划触发时间。 */
    scheduledFor: z.string().datetime().optional(),
    createdAt: z.string().datetime(),
    startedAt: z.string().datetime().nullable(),
    endedAt: z.string().datetime().nullable(),
    failureCode: z.string().nullable(),
    pendingHumanRequestId: id.nullable().optional(),
    continuation: z
      .object({
        requestId: id,
        sessionId: z.string().min(1).max(200),
        prompt: z.string().min(1).max(40_000),
      })
      .strict()
      .nullable()
      .optional(),
    processState: z.enum([
      'not_started',
      'active',
      'confirmed_ended',
      'uncertain',
    ]),
  })
  .strict()

export const deliverySchema = z
  .object({
    id,
    version,
    runId: id,
    taskId: id,
    answer: z.string().max(200_000),
    diff: z.string().max(500_000),
    headCommit: z.string(),
    contributionDiff: z.string().max(500_000).optional(),
    inputDeliveryIds: z.array(id).max(144).optional(),
    createdAt: z.string().datetime(),
  })
  .strict()

export const acceptanceSchema = z
  .object({
    id,
    deliveryId: id,
    taskId: id,
    decision: z.enum(['accepted', 'returned']),
    reason: z.string().max(20_000),
    actor: z.literal('local-owner'),
    createdAt: z.string().datetime(),
  })
  .strict()

export type Project = z.infer<typeof projectSchema>
export type RoleVersion = z.infer<typeof roleVersionSchema>
export type RunRole = z.infer<typeof runRoleSchema>
export type Task = z.infer<typeof taskSchema>
export type Run = z.infer<typeof runSchema>
export type RunStatus = z.infer<typeof runStatusSchema>
export type Delivery = z.infer<typeof deliverySchema>
export type Acceptance = z.infer<typeof acceptanceSchema>
