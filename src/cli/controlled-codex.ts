import type { CliPromptInput } from './types.js'
import {
  codexTrustedToolArgs,
  type TrustedAppTools,
} from './trusted-app-tools.js'

export interface ControlledCodexPolicy {
  permission: 'read-only' | 'workspace-write'
  providerBaseUrl?: string
  appTools?: TrustedAppTools
  /** 图片由 CLI 直接送给模型；其他文件由模型按路径读取。 */
  attachments?: { images: readonly string[] }
}

/** 登录账号连接的云端应用会直接改动外部账号，不属于项目执行，两种权限都关闭。 */
export const withoutCloudApps = ['-c', 'features.apps=false'] as const

/** 只读角色在沙箱内执行；用户配置里的 MCP 不受沙箱约束，因此不加载。 */
const readOnlyArgs = [
  '--sandbox',
  'read-only',
  '-c',
  'approval_policy="never"',
  ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="mxc"'] : []),
]

/** 用等号连接：该参数可接多个值，分开写会把后面的提示词也当成图片。 */
const imageArgs = (policy: ControlledCodexPolicy): string[] =>
  (policy.attachments?.images ?? []).map((path) => `--image=${path}`)

/** 可写角色与 Agent-Team 一致：不用沙箱，可运行命令和联网，并沿用本机 Codex 配置。 */
export const controlledCodexArgs = (input: {
  prompt: string
  promptInput: CliPromptInput
  policy: ControlledCodexPolicy
  model?: string
  sessionId?: string
  reasoningEffort?: string
}): string[] => {
  const writable = input.policy.permission === 'workspace-write'
  const args = [...(writable ? [] : readOnlyArgs), ...withoutCloudApps]

  if (input.policy.providerBaseUrl)
    args.push(...providerArgs(input.policy.providerBaseUrl))
  if (input.policy.appTools)
    args.push(...codexTrustedToolArgs(input.policy.appTools))
  args.push('exec')
  if (input.sessionId) args.push('resume')
  args.push(...imageArgs(input.policy))
  args.push('--json', '--skip-git-repo-check')
  args.push(
    ...(writable
      ? ['--dangerously-bypass-approvals-and-sandbox']
      : ['--ignore-user-config', '--ignore-rules']),
  )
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

/**
 * 可写角色的双向执行：沙箱与审批策略在开会话时指定，其余参数与 exec 相同。
 * app-server 不能忽略用户配置里的 MCP，会绕过只读限制，因此只读角色不使用。
 */
export const controlledAppServerArgs = (
  policy: ControlledCodexPolicy,
): string[] => [
  ...withoutCloudApps,
  ...(policy.providerBaseUrl ? providerArgs(policy.providerBaseUrl) : []),
  ...(policy.appTools ? codexTrustedToolArgs(policy.appTools) : []),
  'app-server',
  '--stdio',
]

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
