import { nativeRequestSchema } from './native-request-contracts.js'
import { z } from 'zod'
import {
  acceptanceSchema,
  deliverySchema,
  projectSchema,
  roleVersionSchema,
  runSchema,
  taskSchema,
} from './business-contracts.js'
import {
  modelProfileSchema,
  requirementVersionSchema,
  teamVersionSchema,
} from './product-contracts.js'
import { roleReadinessSchema } from './role-contracts.js'
import { scheduleRunSchema, scheduleSchema } from './schedule-contracts.js'
import { activitySchema } from './activity-contracts.js'
import { humanRequestSchema } from './human-contracts.js'
import { feishuBindingSchema } from './feishu-contracts.js'
import {
  skillSourceSchema,
  skillImportSchema,
  skillPackageSchema,
} from './skill-contracts.js'

export const workspaceSnapshotSchema = z
  .object({
    cursor: z.number().int().nonnegative(),
    projects: z.array(projectSchema),
    roles: z.array(roleVersionSchema),
    tasks: z.array(taskSchema),
    runs: z.array(runSchema),
    deliveries: z.array(deliverySchema),
    acceptances: z.array(acceptanceSchema),
    models: z.array(modelProfileSchema).default([]),
    requirements: z.array(requirementVersionSchema).default([]),
    teams: z.array(teamVersionSchema).default([]),
    roleReadiness: z.array(roleReadinessSchema).default([]),
    nativeRequests: z.array(nativeRequestSchema).max(32).optional(),
    humanRequests: z.array(humanRequestSchema).default([]),
    feishuBinding: feishuBindingSchema.nullable().default(null),
    skillSources: z.array(skillSourceSchema).default([]),
    skillImports: z.array(skillImportSchema).default([]),
    skills: z.array(skillPackageSchema).default([]),
    schedules: z.array(scheduleSchema).default([]),
    /** 每个定时任务最近 10 条运行记录，新的在前。 */
    scheduleRuns: z.array(scheduleRunSchema).default([]),
    logs: z.array(activitySchema),
  })
  .strict()

export type WorkspaceSnapshot = z.infer<typeof workspaceSnapshotSchema>
