import { readFileSync } from 'node:fs'
import {
  controlledCodexArgs,
  withoutCloudApps,
  providerArgs,
  type ControlledCodexPolicy,
} from './controlled-codex.js'
import { extractProviderErrorDetails } from '../core/provider-error.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type CliAdapter,
  type CliPromptInput,
  type CliEvent,
  type CliRunStats,
  CODEX_REASONING_EFFORTS,
} from './types.js'
import {
  CLARIFICATION_TOOL_NAME,
  PRODUCT_SPEC_TOOL_NAME,
  DISPATCH_TASK_TOOL_NAME,
  REQUEST_APPROVAL_TOOL_NAME,
  PLAN_REVIEW_TOOL_NAME,
  SCHEDULE_MANAGE_TOOL_NAME,
  codexAppToolArgs,
} from './app-tools.js'

interface CodexEvent {
  type?: unknown
  thread_id?: unknown
  model?: unknown
  item?: unknown
  usage?: unknown
  error?: unknown
  message?: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

const asNumber = (value: unknown): number | undefined => {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

const asModelName = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const model = value.trim()
  return model ? model : undefined
}

const configModel = (path: string): string | undefined => {
  try {
    const content = readFileSync(path, 'utf8')
    const match = content.match(/^\s*model\s*=\s*["']([^"']+)["']\s*$/m)
    return match ? asModelName(match[1]) : undefined
  } catch {
    return undefined
  }
}

// Codex exec 的 thread.started 通常不返回 model；先读 Agent Team profile，
// 缺失时回退用户的默认 config.toml。CLI 真正报告模型时会优先采用报告值。
const configuredCodexModel = (): string | undefined => {
  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  return (
    configModel(join(codexHome, 'agent-team-runtime.config.toml')) ??
    configModel(join(codexHome, 'config.toml'))
  )
}

const shortText = (value: unknown, maxLength = 72): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

const firstChangedPath = (
  item: Record<string, unknown>,
): string | undefined => {
  if (typeof item.path === 'string') return shortText(item.path)
  if (!Array.isArray(item.changes)) return undefined
  const change = item.changes.find(isRecord)
  return change ? shortText(change.path) : undefined
}

const toolInfo = (
  item: Record<string, unknown>,
):
  | {
      toolName: string
      label: string
      detail?: string
      command?: string
    }
  | undefined => {
  if (item.type === 'command_execution') {
    const detail = shortText(item.command)
    return {
      toolName: 'Bash',
      label: '运行命令',
      ...(detail ? { detail } : {}),
      ...(typeof item.command === 'string' ? { command: item.command } : {}),
    }
  }
  if (item.type === 'file_change') {
    const detail = firstChangedPath(item)
    return {
      toolName: 'Edit',
      label: '修改文件',
      ...(detail ? { detail } : {}),
    }
  }
  if (item.type === 'web_search') {
    const detail = shortText(item.query)
    return {
      toolName: 'WebSearch',
      label: '搜索资料',
      ...(detail ? { detail } : {}),
    }
  }
  if (item.type === 'mcp_tool_call') {
    const server = typeof item.server === 'string' ? item.server : ''
    const tool = typeof item.tool === 'string' ? item.tool : ''
    const detail = shortText([server, tool].filter(Boolean).join('.'))
    return {
      toolName: 'MCP',
      label: '调用外部工具',
      ...(detail ? { detail } : {}),
    }
  }
  return undefined
}

const appToolNames: readonly string[] = [
  CLARIFICATION_TOOL_NAME,
  PRODUCT_SPEC_TOOL_NAME,
  DISPATCH_TASK_TOOL_NAME,
  REQUEST_APPROVAL_TOOL_NAME,
  SCHEDULE_MANAGE_TOOL_NAME,
  PLAN_REVIEW_TOOL_NAME,
]

// 应用层 MCP 工具（agent_team 服务）的统一名；其他条目返回 undefined
const appToolName = (item: Record<string, unknown>): string | undefined =>
  item.type === 'mcp_tool_call' &&
  item.server === 'agent_team' &&
  typeof item.tool === 'string' &&
  appToolNames.includes(item.tool)
    ? item.tool
    : undefined

/**
 * 受控模式下人工请求的结束事件。codex-cli 0.175.0 实测：成功为 status=completed 且
 * error=null；参数未过校验或被策略拒绝均为 status=failed。未知状态按未成功处理，
 * 避免把含义不明的结束当成所有者可以批准的请求。
 */
const appToolEnd = (id: string, item: Record<string, unknown>): CliEvent => {
  const input = item.arguments ?? item.input
  return {
    type: 'tool_end',
    toolUseId: id,
    failed:
      item.status !== 'completed' ||
      (item.error !== undefined && item.error !== null) ||
      reportsToolError(item.result),
    ...(input !== undefined && input !== null ? { input } : {}),
  }
}

/** 工具自己判定参数不合规时以 isError 回执，条目状态仍可能是 completed。 */
const reportsToolError = (result: unknown): boolean =>
  isRecord(result) && (result.isError === true || result.is_error === true)

const parseStats = (usage: unknown): CliRunStats | undefined => {
  if (!isRecord(usage)) return undefined
  const inputTokens = asNumber(usage.input_tokens)
  const outputTokens = asNumber(usage.output_tokens)
  const cacheReadTokens = asNumber(usage.cached_input_tokens)

  const totalTokens =
    inputTokens === undefined && outputTokens === undefined
      ? undefined
      : (inputTokens ?? 0) + (outputTokens ?? 0)

  const stats: CliRunStats = {
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  }

  return Object.values(stats).some((value) => value !== undefined)
    ? stats
    : undefined
}

const errorMessage = (event: CodexEvent): string => {
  if (typeof event.message === 'string') return event.message
  if (isRecord(event.error) && typeof event.error.message === 'string') {
    return event.error.message
  }
  return 'Codex 执行失败'
}

const isValidCodexReasoningEffort = (value: string): boolean =>
  (CODEX_REASONING_EFFORTS as readonly string[]).includes(value)

export class CodexAdapter implements CliAdapter {
  // 桌面受控路径等工具成功结束再停止；独立飞书服务没有策略对象，保持原有时机。
  readonly stopToolConfirmation: 'start' | 'completed'

  constructor(private readonly controlledPolicy?: ControlledCodexPolicy) {
    this.stopToolConfirmation = controlledPolicy ? 'completed' : 'start'
  }

  readonly id = 'codex' as const
  readonly command = 'codex'
  readonly displayName = 'Codex'

  // 单次任务
  buildArgs(
    prompt: string,
    promptInput: CliPromptInput,
    options?: { model?: string; reasoningEffort?: string },
  ): string[] {
    if (this.controlledPolicy)
      return controlledCodexArgs({
        prompt,
        promptInput,
        policy: this.controlledPolicy,
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.reasoningEffort
          ? { reasoningEffort: options.reasoningEffort }
          : {}),
      })

    const args = [
      ...codexAppToolArgs(),
      'exec',
      '--json',
      '--skip-git-repo-check',
    ]

    if (options?.model) {
      args.push('-m', options.model)
    }

    const effort = options?.reasoningEffort?.trim().toLowerCase()
    if (effort && isValidCodexReasoningEffort(effort)) {
      args.push('-c', `model_reasoning_effort="${effort}"`)
    }

    // Windows 上沙箱功能不支持，必须完全禁用；approvals 也一并绕过。
    if (process.platform === 'win32') {
      args.push('--dangerously-bypass-approvals-and-sandbox')
    } else {
      args.push('--yolo')
    }
    // 从 stdin 读取 prompt，规避 Windows 下 shell 参数转义问题。
    args.push(promptInput === 'stdin' ? '-' : prompt)
    return args
  }

  // 多轮询问使用
  buildResumeArgs(
    prompt: string,
    sessionId: string,
    promptInput: CliPromptInput,
    options?: { model?: string; reasoningEffort?: string },
  ): string[] {
    if (this.controlledPolicy)
      return controlledCodexArgs({
        prompt,
        promptInput,
        sessionId,
        policy: this.controlledPolicy,
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.reasoningEffort
          ? { reasoningEffort: options.reasoningEffort }
          : {}),
      })

    const args = [
      ...codexAppToolArgs(),
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
    ]

    if (options?.model) {
      args.push('-m', options.model)
    }

    const effort = options?.reasoningEffort?.trim().toLowerCase()
    if (effort && isValidCodexReasoningEffort(effort)) {
      args.push('-c', `model_reasoning_effort="${effort}"`)
    }

    args.push(sessionId)

    // Windows 上沙箱功能不支持，必须完全禁用；approvals 也一并绕过。
    if (process.platform === 'win32') {
      args.push('--dangerously-bypass-approvals-and-sandbox')
    } else {
      args.push('--yolo')
    }
    // 从 stdin 读取 prompt，规避 Windows 下 shell 参数转义问题。
    args.push(promptInput === 'stdin' ? '-' : prompt)
    return args
  }

  // exec 模式没有压缩指令，压缩只能通过 app-server 的 JSON-RPC 通道发起（thread/compact/start）
  buildCompactPlan(sessionId: string) {
    const baseUrl = this.controlledPolicy?.providerBaseUrl
    return {
      protocol: 'codex-app-server' as const,
      command: this.command,
      // 自定义模型服务只存在于命令行参数里，缺少它会话无法打开。
      args: [
        ...(this.controlledPolicy ? withoutCloudApps : []),
        ...(baseUrl ? providerArgs(baseUrl) : []),
        'app-server',
        '--stdio',
      ],
      sessionId,
    }
  }

  parseEvents(line: string): CliEvent[] {
    let event: CodexEvent
    try {
      event = JSON.parse(line) as CodexEvent
    } catch {
      return []
    }

    if (
      event.type === 'thread.started' &&
      typeof event.thread_id === 'string'
    ) {
      const reportedModel = asModelName(event.model)

      const model =
        reportedModel ??
        (this.controlledPolicy ? undefined : configuredCodexModel())

      return [
        ...(model
          ? [
              {
                type: 'model' as const,
                model,
                source: reportedModel
                  ? ('reported' as const)
                  : ('configured' as const),
              },
            ]
          : []),
        { type: 'session', sessionId: event.thread_id },
      ]
    }
    if (event.type === 'error' || event.type === 'turn.failed') {
      return [
        {
          type: 'error',
          message: errorMessage(event),
          details: extractProviderErrorDetails(event),
        },
      ]
    }
    if (event.type === 'turn.completed') {
      const stats = parseStats(event.usage)
      return stats ? [{ type: 'stats', stats }] : []
    }
    if (!isRecord(event.item)) return []
    const item = event.item
    if (
      event.type === 'item.completed' &&
      item.type === 'agent_message' &&
      typeof item.text === 'string'
    ) {
      const result: CliEvent = { type: 'result', answer: item.text }
      if (!this.controlledPolicy) return [result]
      return [
        { type: 'assistant_preview', mode: 'replace', text: item.text },
        result,
      ]
    }
    if (typeof item.id !== 'string') return []
    const tool = toolInfo(item)
    if (!tool) return []
    if (event.type === 'item.started') {
      const events: CliEvent[] = [
        {
          type: 'tool_start',
          toolUseId: item.id,
          ...tool,
        },
      ]

      // 应用层 MCP 工具（agent_team 服务）：额外吐 tool_call，把原始入参交给应用层
      const appTool = appToolName(item)
      if (appTool) {
        events.push({
          type: 'tool_call',
          toolUseId: item.id,
          toolName: appTool,
          input: item.arguments ?? item.input,
        })
      }
      return events
    }
    if (event.type === 'item.completed') {
      if (this.controlledPolicy && appToolName(item))
        return [appToolEnd(item.id, item)]
      const exitCode = asNumber(item.exit_code)
      return [
        {
          type: 'tool_end',
          toolUseId: item.id,
          failed:
            item.status === 'failed' ||
            (exitCode !== undefined && exitCode !== 0),
        },
      ]
    }
    return []
  }
}
