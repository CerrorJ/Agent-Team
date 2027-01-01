import { randomUUID } from 'node:crypto'
import { AgyAdapter } from '../cli/agy-adapter.js'
import { ClaudeAdapter } from '../cli/claude-adapter.js'
import { CodexAdapter } from '../cli/codex-adapter.js'
import type { Run } from './business-contracts.js'
import type { ModelProfile } from './product-contracts.js'
import type { CliAdapter } from '../cli/types.js'
import { assertEnginePermission } from './task-engine.js'
import { runToolPolicy } from './human-mcp-runtime.js'
import {
  credentialBindingSchema,
  type CredentialResolver,
} from './credential-contracts.js'

/** CLI 和模型来自不可变快照；只有运行时向可信宿主解析密钥，业务存储不接触明文。 */
export const executionModel = async (
  run: Run,
  credentials?: CredentialResolver,
  attachments: { directories: string[]; images: string[] } = {
    directories: [],
    images: [],
  },
): Promise<{
  queryEnv?: Record<string, string>
  adapter: CliAdapter
  env: Record<string, string>
  environment?: 'isolated'
}> => {
  const role = run.roleSnapshot
  assertApprovalPolicy(run)
  const profile = role.modelProfileSnapshot
  const custom = await resolveProvider({ profile, cli: role.cli, credentials })

  const policy = {
    ...runToolPolicy(run),
    attachments,
    nativeApproval: Boolean(run.nativeApproval),
  }

  if (role.cli === 'agy') return agyRuntime(run, policy)

  const adapter =
    role.cli === 'claude'
      ? new ClaudeAdapter({
          ...policy,
          serverName:
            'agent_team_' + randomUUID().replaceAll('-', '').slice(0, 16),
          customProvider: custom !== undefined,
        })
      : new CodexAdapter({
          ...policy,
          ...(custom ? { providerBaseUrl: custom.baseUrl } : {}),
        })

  const modelKey = role.cli === 'claude' ? 'ANTHROPIC_MODEL' : 'OPENAI_MODEL'

  return {
    adapter,
    ...(policy.appTools ? { queryEnv: policy.appTools.env } : {}),
    ...(custom ? { environment: 'isolated' as const } : {}),
    env: {
      ...(role.model ? { [modelKey]: role.model } : {}),
      ...effortEnvironment(run),
      ...custom?.env,
    },
  }
}

/** 本次对话选择的推理强度优先于模型配置；都未指定时由 CLI 决定。 */
const effortEnvironment = (run: Run): Record<string, string> => {
  const { cli, modelProfileSnapshot } = run.roleSnapshot
  const effort = run.reasoningEffort || modelProfileSnapshot?.reasoningEffort
  if (!effort) return {}
  if (cli === 'agy') return { AGY_THOUGHT_LEVEL: effort }
  return cli === 'claude'
    ? { CLAUDE_REASONING_EFFORT: effort }
    : { CODEX_REASONING_EFFORT: effort }
}

const resolveProvider = async (input: {
  profile: ModelProfile | null | undefined
  cli: Run['roleSnapshot']['cli']
  credentials: CredentialResolver | undefined
}) => {
  const { profile, cli, credentials } = input
  if (!profile || profile.provider === 'cli-managed') return undefined

  if (cli === 'agy') throw new Error('CLI_MODEL_MISMATCH')

  const expected =
    cli === 'codex' ? 'openai-compatible' : 'anthropic-compatible'

  if (profile.cli !== cli || profile.provider !== expected)
    throw new Error('CLI_MODEL_MISMATCH')
  if (!profile.credentialRef || !credentials)
    throw new Error('MODEL_CREDENTIAL_REQUIRED')

  const binding = credentialBindingSchema.parse({
    reference: profile.credentialRef,
    provider: profile.provider,
    baseUrl: profile.baseUrl,
  })

  const secret = validateSecret(await credentials(binding))

  const env: Record<string, string> =
    cli === 'codex'
      ? { WEFTPILOT_MODEL_SECRET: secret, OPENAI_BASE_URL: binding.baseUrl }
      : {
          ANTHROPIC_API_KEY: secret,
          ANTHROPIC_AUTH_TOKEN: '',
          ANTHROPIC_BASE_URL: binding.baseUrl,
        }

  env.AGENT_TEAM_QUOTA_GROUP = ''

  return {
    baseUrl: binding.baseUrl,
    env,
  }
}

const validateSecret = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > 16384)
    throw new Error('MODEL_CREDENTIAL_REQUIRED')
  return value
}

const agyModel = (model: string): Record<string, string> =>
  model ? { AGY_MODEL: model } : {}

const assertApprovalPolicy = (run: Run) => {
  if (run.nativeApproval && run.roleSnapshot.permission === 'read-only')
    throw new Error('CAPABILITY_UNSUPPORTED')
}

const agyRuntime = (
  run: Run,
  policy: ReturnType<typeof runToolPolicy> & { nativeApproval: boolean },
) => {
  const role = run.roleSnapshot
  assertEnginePermission(role, role.cli)
  if (!policy.appTools) throw new Error('CAPABILITY_UNSUPPORTED')
  return {
    queryEnv: policy.appTools.env,
    adapter: new AgyAdapter(policy.appTools, policy.nativeApproval),
    env: { ...agyModel(role.model), ...effortEnvironment(run) },
  }
}
