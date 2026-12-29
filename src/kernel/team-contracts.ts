import { z } from 'zod'
import { historySessionSchema } from './conversation-session-contracts.js'
import { taskEngineSchema } from './task-engine-contracts.js'
import { attachmentIdsSchema } from './attachment-contracts.js'
import { requirementRefSchema } from './product-contracts.js'
import { configurationFingerprintSchema } from './preflight-fingerprint.js'

const id = z.string().uuid()
const text = z.string().trim().min(1).max(20_000)
const title = z.string().trim().min(1).max(200)
const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/)

/** 与 Agent-Team 相同：一次派活或一次交回各计一轮，默认 16 轮。 */
export const defaultTeamRounds = 16
const teamRoundsSchema = z.number().int().min(1).max(32)

export const teamCollaborationSchema = z
  .object({
    maxRounds: teamRoundsSchema,
    guidance: z.string().max(8_000).optional(),
  })
  .strict()

/** 主理人派给成员的一次交接；returned 表示结果已交回主理人。 */
export const teamDispatchRecordSchema = z
  .object({
    leadRunId: id,
    round: z.number().int().positive(),
    review: z.boolean(),
    returned: z.boolean(),
    replacedRoleId: id.optional(),
  })
  .strict()

export const teamCommandSchemas = [
  z
    .object({
      type: z.literal('team.createTask'),
      teamId: id,
      expectedTeamVersion: z.number().int().positive(),
      expectedProjectVersion: z.number().int().positive().optional(),
      projectId: id,
      title,
      goal: text,
      acceptanceCriteria: text,
      steps: z
        .array(
          z
            .object({
              key,
              roleId: id,
              title,
              goal: text,
              acceptanceCriteria: text,
              dependsOn: z.array(key).max(12),
            })
            .strict(),
        )
        .min(1)
        .max(12)
        // 升级前的固定分工，仅供兼容；缺省时由主理人自主协作。
        .optional(),
      guidance: z.string().trim().max(8_000).optional(),
      maxRounds: teamRoundsSchema.optional(),
      engine: taskEngineSchema.optional(),
      requirementRef: requirementRefSchema.nullable().optional(),
      /** 由主理人接上的历史会话。 */
      historySession: historySessionSchema.optional(),
      attachmentIds: attachmentIdsSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('team.start'),
      taskId: id,
      expectedVersion: z.number().int().positive(),
      expectedConfigurationFingerprint:
        configurationFingerprintSchema.optional(),
    })
    .strict(),
] as const
