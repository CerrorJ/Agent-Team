import { projectFeishuInputSchema } from './project-feishu-contracts.js'
export * from './project-feishu-contracts.js'
import { z } from 'zod'
import { businessCommandSchema } from './business-contracts.js'
import { preflightInputSchema } from './preflight-contracts.js'
import { cliCheckInputSchema } from './cli-check-contracts.js'
import { cliSessionsInputSchema } from './conversation-session-contracts.js'
import { skillRequestSchemas } from './skill-requests.js'
import { projectInspectionInputSchema } from './project-inspection-contracts.js'
import { taskTimelineInputSchema } from './task-timeline-contracts.js'
import { PROTOCOL_VERSION, requestBase } from './request-base.js'
import { maintenanceRequestSchemas } from './maintenance-requests.js'
export * from './project-inspection-contracts.js'
export * from './cli-check-contracts.js'
export * from './conversation-session-contracts.js'
export * from './preflight-contracts.js'
export * from './business-contracts.js'
export * from './project-contracts.js'
export * from './activity-contracts.js'
export * from './product-contracts.js'
export * from './role-contracts.js'
export * from './workspace-contracts.js'
export * from './credential-contracts.js'
export * from './human-contracts.js'
export * from './feishu-contracts.js'
export * from './skill-contracts.js'
export * from './skill-discovery-contracts.js'
export * from './backup-contracts.js'
export * from './restore-contracts.js'
export * from './feishu-restore-contracts.js'
export * from './diagnostic-contracts.js'
export * from './task-run-input-contracts.js'
export * from './schedule-contracts.js'
export type { ScheduleRule } from '../domain/schedule-rule.js'
export * from './task-timeline-contracts.js'
export * from './live-cli-contracts.js'
export * from './run-usage-contracts.js'
export * from './health-contracts.js'
export * from './run-reconcile-contracts.js'

export { PROTOCOL_VERSION }
export const KERNEL_VERSION = '0.29.0'
export const DATA_SCHEMA_VERSION = 20

/** 私有连接也必须校验输入；业务操作使用版本化命令，不接受任意 shell 或文件访问。 */
export const requestSchema = z.discriminatedUnion('method', [
  z.object({ ...requestBase, method: z.literal('kernel.handshake') }).strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.project'),
      input: projectFeishuInputSchema,
    })
    .strict(),
  z.object({ ...requestBase, method: z.literal('kernel.health') }).strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.project.inspect'),
      input: projectInspectionInputSchema,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.cliSessions'),
      input: cliSessionsInputSchema,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('kernel.cliCheck'),
      input: cliCheckInputSchema,
    })
    .strict(),
  z
    .object({ ...requestBase, method: z.literal('kernel.diagnostics') })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.pair.start'),
      name: z.string().trim().min(1).max(80),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.pair.status'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.pair.credentials'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.pair.cancel'),
      id: z.string().uuid(),
    })
    .strict(),
  z.object({ ...requestBase, method: z.literal('feishu.connect') }).strict(),
  z.object({ ...requestBase, method: z.literal('feishu.disconnect') }).strict(),
  z.object({ ...requestBase, method: z.literal('feishu.status') }).strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.role.connect'),
      roleId: z.string().uuid(),
      expectedRoleVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.role.disconnect'),
      roleId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('feishu.role.status'),
      roleId: z.string().uuid(),
    })
    .strict(),
  ...maintenanceRequestSchemas,
  z
    .object({ ...requestBase, method: z.literal('workspace.snapshot') })
    .strict(),
  ...skillRequestSchemas,
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.preflight'),
      input: preflightInputSchema,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.command'),
      key: z.string().uuid(),
      command: businessCommandSchema,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.delivery'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.run'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.runPreview'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.activity'),
      id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.taskTimeline'),
      input: taskTimelineInputSchema,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('kernel.events'),
      after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('kernel.shutdown'),
      acknowledgeExit: z.literal(true).optional(),
    })
    .strict(),
])

/** 仅供嵌入式宿主确认已收到停机结果；不能触发或替代业务停机。 */
export const shutdownAcknowledgementSchema = z
  .object({
    kind: z.literal('shutdown-ack'),
    ...requestBase,
  })
  .strict()

export const eventSchema = z
  .object({
    protocolVersion: z.literal(PROTOCOL_VERSION),
    eventId: z.string().uuid(),
    sequence: z.number().int().positive(),
    occurredAt: z.string().datetime(),
    type: z.enum(['kernel.started', 'kernel.stopped']),
  })
  .strict()

export const handshakeSchema = z
  .object({
    kernelVersion: z.literal(KERNEL_VERSION),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    dataSchemaVersion: z.literal(DATA_SCHEMA_VERSION),
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
    capabilities: z.array(
      z.enum([
        'health',
        'persistent-events',
        'graceful-shutdown',
        'local-workflow',
        'product-catalog',
        'requirement-metadata',
        'project-settings',
        'role-engine-separation',
        'conversation-resume',
        'team-autonomy',
        'schedules',
        'agent-schedules',
        'context-compaction',
        'cli-history',
        'product-spec',
        'role-configuration',
        'role-copy',
        'task-preflight',
        'team-workflow',
        'team-configuration',
        'codex-and-claude',
        'human-workflow',
        'feishu-channel',
        'role-feishu-routing',
        'project-feishu-topics',
        'skills',
        'skill-discovery',
        'model-efforts',
        'workspace-backup',
        'environment-diagnostics',
        'cli-checks',
        'project-inspection',
        'silent-start',
        'restore-abort',
        'feishu-restore-confirmation',
        'run-reconcile',
        'directory-confirmation',
        'default-workspace',
        'run-usage',
        'feishu-dispatch',
        'run-steer',
      ]),
    ),
    /** silent 仅用于候选内核核验；此时 health 的 running 不代表可受理执行。 */
    activation: z.enum(['active', 'silent']),
    unavailable: z.array(z.string()),
    runtime: z
      .object({ node: z.string(), platform: z.string(), arch: z.string() })
      .strict(),
  })
  .strict()

export const responseSchema = z.discriminatedUnion('status', [
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      requestId: z.string().uuid(),
      status: z.enum(['completed', 'accepted']),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      requestId: z.string().uuid().nullable(),
      status: z.literal('rejected'),
      error: z
        .object({
          code: z.string().regex(/^[A-Z_]+$/),
          message: z.string(),
          retryable: z.boolean(),
        })
        .strict(),
    })
    .strict(),
])

export type KernelRequest = z.infer<typeof requestSchema>
export type KernelResponse = z.infer<typeof responseSchema>
export type KernelEvent = z.infer<typeof eventSchema>
export type KernelHandshake = z.infer<typeof handshakeSchema>
