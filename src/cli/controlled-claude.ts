import type { CliPromptInput } from './types.js'
import { humanOutputJsonSchema } from './structured-human-output.js'
import { SCHEDULE_TOOL, SPEC_TOOL, type RunTool } from '../domain/run-tools.js'
import {
  humanOutputInstructions,
  scheduleInstructions,
  specInstructions,
  teamDispatchInstructions,
} from './human-output-instructions.js'

export interface ControlledClaudePolicy {
  permission: 'read-only' | 'workspace-write'
  nativeApproval?: boolean
  humanRequests?: boolean
  serverName?: string
  appTools?: import('./trusted-app-tools.js').TrustedAppTools
  teamDispatch?: boolean
  requestTools?: readonly RunTool[] | undefined
  /** 使用角色自己的模型服务和密钥，不能再读入本机配置里的端点。 */
  customProvider?: boolean
  /** 附件存放在工作目录之外，只读角色需要显式放行才能读取。 */
  attachments?: { directories: readonly string[] }
}

const outputInstructions = (policy: ControlledClaudePolicy): string =>
  [
    humanOutputInstructions,
    policy.teamDispatch ? teamDispatchInstructions : '',
    policy.requestTools?.includes(SCHEDULE_TOOL) ? scheduleInstructions : '',
    policy.requestTools?.includes(SPEC_TOOL) ? specInstructions : '',
  ].join('')

/**
 * 可写角色与 Agent-Team 一致：完整工具、命令与联网，沿用本机配置、项目规则和技能。
 * 只读角色只有读取工具，也不运行 Hook 与 MCP；仍读取本机配置，否则找不到用户的模型端点。
 */
const permissionArgs = (policy: ControlledClaudePolicy): string[] =>
  policy.permission === 'workspace-write'
    ? [
        ...(policy.nativeApproval
          ? [
              '--permission-mode',
              'default',
              '--permission-prompts',
              'host',
              // host 选择由客户端批准，stdio 才会把请求发到双向控制通道。
              '--permission-prompt-tool',
              'stdio',
            ]
          : ['--dangerously-skip-permissions']),
        // 定时任务由系统统一管理；CLI 自带的计划随本次进程结束而消失。
        '--disallowedTools',
        'CronCreate,CronDelete,CronList',
      ]
    : [
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--permission-mode',
        'dontAsk',
        '--tools',
        'Read,Glob,Grep',
        '--settings',
        '{"disableAllHooks":true}',
      ]

export const controlledClaudeArgs = (input: {
  prompt: string
  promptInput: CliPromptInput
  policy: ControlledClaudePolicy
  model?: string
  reasoningEffort?: string
  sessionId?: string
}): string[] => {
  const args = [
    ...permissionArgs(input.policy),
    ...(input.policy.attachments?.directories ?? []).flatMap((directory) => [
      '--add-dir',
      directory,
    ]),
    // 配置文件里的端点和密钥会覆盖环境变量，混用会把密钥发给另一家服务。
    ...(input.policy.customProvider ? ['--setting-sources', ''] : []),
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
  ]

  if (input.policy.appTools) args.push(...hostArgs(input.policy))
  else if (input.policy.humanRequests)
    args.push(
      '--json-schema',
      humanOutputJsonSchema(input.policy),
      '--append-system-prompt',
      outputInstructions(input.policy),
    )
  if (input.model) args.push('--model', input.model)
  if (input.reasoningEffort) args.push('--effort', input.reasoningEffort)
  if (input.sessionId) args.push('--resume', input.sessionId)
  args.push('-p')
  if (input.promptInput === 'argument') args.push(input.prompt)
  return args
}

const hostArgs = (policy: ControlledClaudePolicy) => {
  if (
    policy.permission !== 'workspace-write' ||
    policy.humanRequests ||
    !policy.serverName
  )
    throw new Error('CAPABILITY_UNSUPPORTED')
  return [
    '--mcp-config',
    JSON.stringify({ mcpServers: { [policy.serverName]: policy.appTools } }),
    '--append-system-prompt',
    '平时直接回答。业务澄清、审批、派活、方案与调度仅使用本轮宿主 ' +
      policy.serverName +
      ' 注册的工具。提交需等待的请求后立即结束本轮，未收到审批不得执行。工具不可用时说明原因，禁止用文本模拟请求。',
  ]
}
