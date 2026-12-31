import { z } from 'zod'
import {
  cliIdSchema,
  reasoningEffortSchema,
  requirementRefSchema,
} from './product-contracts.js'

/** 模型可逐次更换；空字符串表示沿用模型配置或 CLI 自身的默认值。 */
export const engineModelSchema = z
  .object({
    modelProfileRef: requirementRefSchema.nullable(),
    model: z.string().trim().max(200),
    reasoningEffort: reasoningEffortSchema,
  })
  .strict()

/** selection 缺省时跟随角色当前的默认模型。 */
export const taskEngineSchema = z
  .object({
    cli: cliIdSchema,
    selection: engineModelSchema.optional(),
    nativeApproval: z.literal(true).optional(),
  })
  .strict()

export type EngineModel = z.infer<typeof engineModelSchema>
export type TaskEngine = z.infer<typeof taskEngineSchema>
