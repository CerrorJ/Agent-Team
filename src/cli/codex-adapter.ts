import { readFileSync } from 'node:fs'
import { CodexConnection } from './codex-connection.js'
import type { InteractivePlan } from './interactive.js'
import {
  controlledAppServerArgs,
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
import { codexAppServerToolArgs, codexAppToolArgs } from './app-tools.js'
import { codexToolEnded, codexToolStarted } from './codex-items.js'
import type { CodexProvider } from './codex-provider.js'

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

  constructor(
    private readonly controlledPolicy?: ControlledCodexPolicy,
    /** 仅独立飞书服务使用；桌面内核的服务在策略对象里。 */
    private readonly roleProvider?: CodexProvider,
  ) {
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
      ...(this.roleProvider?.args ?? []),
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
      ...(this.roleProvider?.args ?? []),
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
        ...(this.roleProvider?.args ?? []),
        'app-server',
        '--stdio',
      ],
      sessionId,
    }
  }

  /** 只读角色保持 exec；没有策略对象的独立飞书服务与它的 exec 一样是完全访问。 */
  interactivePlan(): InteractivePlan | undefined {
    const policy = this.controlledPolicy
    if (policy?.permission === 'read-only') return undefined
    return {
      args: policy
        ? controlledAppServerArgs(policy)
        : [
            ...codexAppServerToolArgs(),
            ...(this.roleProvider?.args ?? []),
            'app-server',
            '--stdio',
          ],
      connect: (host) => new CodexConnection(host, this.roleProvider?.id),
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
    const controlled = this.controlledPolicy !== undefined
    if (event.type === 'item.started') return codexToolStarted(item)
    if (event.type === 'item.completed') return codexToolEnded(item, controlled)
    return []
  }
}
