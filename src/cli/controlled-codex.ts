import type { CliPromptInput } from './types.js'
import {
  codexTrustedToolArgs,
  type TrustedAppTools,
} from './trusted-app-tools.js'

export interface ControlledCodexPolicy {
  permission: 'read-only' | 'workspace-write'
  providerBaseUrl?: string
  appTools?: TrustedAppTools
}

/** 登录账号连接的云端应用不受沙箱约束，只读执行也能借它改动外部账号。 */
export const withoutCloudApps = ['-c', 'features.apps=false'] as const

/** 桌面执行明确权限，不继承旧飞书入口的 bypass，也不修改用户 CLI 配置。 */
export const controlledCodexArgs = (input: {
  prompt: string
  promptInput: CliPromptInput
  policy: ControlledCodexPolicy
  model?: string
  sessionId?: string
  reasoningEffort?: string
}): string[] => {
  const args = [
    '--sandbox',
    input.policy.permission,
    '-c',
    'approval_policy="never"',
    '-c',
    'sandbox_workspace_write.network_access=false',
    ...withoutCloudApps,
  ]

  if (process.platform === 'win32') args.push('-c', 'windows.sandbox="mxc"')
  if (input.policy.providerBaseUrl)
    args.push(...providerArgs(input.policy.providerBaseUrl))
  if (input.policy.appTools)
    args.push(...codexTrustedToolArgs(input.policy.appTools))
  args.push('exec')
  if (input.sessionId) args.push('resume')
  args.push('--json', '--ignore-user-config', '--ignore-rules')
  if (input.model) args.push('--model', input.model)
  if (input.reasoningEffort)
    args.push(
      '-c',
      `model_reasoning_effort=${JSON.stringify(input.reasoningEffort)}`,
    )
  if (input.sessionId) args.push(input.sessionId)
  args.push(input.promptInput === 'stdin' ? '-' : input.prompt)
  return args
}

export const providerArgs = (baseUrl: string): string[] => [
  '-c',
  'model_provider="weftpilot"',
  '-c',
  `model_providers.weftpilot={name="WeftPilot",base_url=${JSON.stringify(baseUrl)},env_key="WEFTPILOT_MODEL_SECRET",wire_api="responses",requires_openai_auth=false}`,
  '-c',
  'shell_environment_policy.filters={"WEFTPILOT_MODEL_SECRET"="exclude"}',
  '-c',
  'shell_environment_policy.ignore_default_excludes=false',
]
