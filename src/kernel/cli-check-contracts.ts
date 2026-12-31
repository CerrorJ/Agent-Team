import { z } from 'zod'
import { CLI_IDS } from '../cli/types.js'
import { cliUsageSchema } from './live-cli-contracts.js'

export const modelEffortSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)

/** 仅允许内置的只读命令；渠道不能提交命令参数、环境变量、路径或登录凭据。 */
export const cliCheckInputSchema = z
  .object({
    cli: z.enum(CLI_IDS),
    check: z.enum(['version', 'sign-in', 'usage', 'models']),
  })
  .strict()

export const cliCheckResultSchema = z
  .object({
    ...cliCheckInputSchema.shape,
    checkedAt: z.string().datetime(),
    state: z.enum([
      'passed',
      'attention',
      'failed',
      'unavailable',
      'uncertain',
    ]),
    code: z.enum([
      'CLI_VERSION_READ',
      'CLI_USAGE_READ',
      'CLI_MODELS_READ',
      'CLI_MODELS_UNAVAILABLE',
      'CLI_USAGE_UNAVAILABLE',
      'CLI_SIGNED_IN',
      'CLI_SIGNED_OUT',
      'CLI_UNAVAILABLE',
      'CLI_CHECK_FAILED',
      'CLI_CHECK_OUTPUT_INVALID',
      'CLI_CHECK_OUTPUT_LIMIT',
      'CLI_CHECK_TIMEOUT',
      'CLI_CHECK_STOP_UNCERTAIN',
    ]),
    version: z
      .string()
      .regex(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/)
      .max(64)
      .optional(),
    /** 仅版本探针返回桌面适配层的预期能力；登录、模型与实际握手仍待验证。 */
    execution: z
      .object({
        minimum: z.string().regex(/^\d+\.\d+\.\d+$/),
        writable: z.enum([
          'stream-json',
          'app-server',
          'acp',
          'once',
          'unsupported',
        ]),
        readOnly: z.enum(['stream-json', 'once', 'unsupported']),
        compact: z.boolean(),
        images: z.enum(['native', 'negotiated', 'file', 'unsupported']),
        permissions: z.literal('host-policy'),
      })
      .strict()
      .optional(),
    usage: cliUsageSchema.optional(),
    models: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,199}$/),
            name: z.string().trim().min(1).max(150),
            /** 缺省表示 CLI 没有说明；空数组表示该模型不能调整强度。 */
            efforts: z.array(modelEffortSchema).max(12).optional(),
            isDefault: z.literal(true).optional(),
          })
          .strict(),
      )
      .max(64)
      .optional(),
    processState: z.enum(['confirmed_ended', 'uncertain']),
    accountScope: z.literal('cli-default-account'),
    modelConnection: z.literal('unverified'),
  })
  .strict()

export type CliCheckInput = z.infer<typeof cliCheckInputSchema>
export type CliCheckResult = z.infer<typeof cliCheckResultSchema>
