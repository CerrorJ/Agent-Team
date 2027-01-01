import { ClaudeConnection } from './claude-connection.js'
import { claudeLiveEvents } from './claude-live-events.js'
import type { InteractivePlan } from './interactive.js'
import { promptInputForPlatform } from './types.js'
import { parseStructuredHumanOutput } from './structured-human-output.js'
import {
  controlledClaudeArgs,
  type ControlledClaudePolicy,
} from './controlled-claude.js'
import { extractProviderErrorDetails } from '../core/provider-error.js'
import type {
  CliAdapter,
  CliPromptInput,
  CliEvent,
  CliRunStats,
} from './types.js'
import { appToolNames, claudeAppToolArgs } from './app-tools.js'

// 原始数据结构
interface ClaudeEvent {
  isReplay?: unknown
  type?: unknown
  subtype?: unknown
  event?: unknown
  parent_tool_use_id?: unknown
  rate_limit_info?: unknown
  model?: unknown
  is_error?: unknown
  result?: unknown
  structured_output?: unknown
  permission_denials?: unknown
  session_id?: unknown
  duration_ms?: unknown
  num_turns?: unknown
  usage?: unknown
  modelUsage?: unknown
  message?: unknown
  error?: unknown
  errors?: unknown
}

// 原始数据结构-content中的数据
interface ClaudeContentBlock {
  content?: unknown
  type?: unknown
  text?: unknown
  id?: unknown
  name?: unknown
  input?: unknown
  tool_use_id?: unknown
  is_error?: unknown
}

// 卡片展示的tool名称映射
const TOOL_LABELS: Record<string, string> = {
  Agent: '启动子任务',
  Bash: '运行命令',
  Edit: '修改文件',
  Glob: '查找文件',
  Grep: '搜索代码',
  Read: '读取文件',
  Task: '启动子任务',
  TaskOutput: '等待子任务完成',
  WebFetch: '读取网页',
  WebSearch: '搜索资料',
  Write: '写入文件',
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

const shortPath = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !value) return undefined
  const normalized = value.replaceAll('\\', '/')
  const parts = normalized.split('/').filter(Boolean)
  return parts.slice(normalized.startsWith('/') ? -2 : -3).join('/')
}

const shortText = (value: unknown, maxLength = 72): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

const toolDetail = (name: string, input: unknown): string | undefined => {
  if (!isRecord(input)) return undefined
  if (['Read', 'Edit', 'Write'].includes(name)) {
    return shortPath(input.file_path)
  }
  if (name === 'Glob') return shortText(input.pattern)
  if (name === 'Grep') return shortText(input.pattern)
  if (name === 'Bash') {
    return shortText(input.description) ?? shortText(input.command)
  }
  if (name === 'Agent' || name === 'Task') {
    return shortText(input.description) ?? shortText(input.prompt)
  }
  if (name === 'WebSearch') return shortText(input.query)
  return undefined
}

/** 说明由模型自拟，可能与实际命令不符，因此另外带上原文。 */
const shellCommand = (name: string, input: unknown): { command?: string } =>
  name === 'Bash' && isRecord(input) && typeof input.command === 'string'
    ? { command: input.command }
    : {}

const messageBlocks = (message: unknown): ClaudeContentBlock[] => {
  if (!isRecord(message) || !Array.isArray(message.content)) return []
  return message.content.filter(isRecord)
}

// 累计token数
const usageTokens = (usage: unknown): number | undefined => {
  if (!isRecord(usage)) return undefined

  const values = [
    asNumber(usage.input_tokens),
    asNumber(usage.output_tokens),
    asNumber(usage.cache_read_input_tokens),
    asNumber(usage.cache_creation_input_tokens),
  ].filter((value): value is number => value !== undefined)

  return values.length
    ? values.reduce((sum, value) => sum + value, 0)
    : undefined
}

// 上下文窗口token数
const contextWindowTokens = (modelUsage: unknown): number | undefined => {
  if (!isRecord(modelUsage)) return undefined

  const windows = Object.values(modelUsage)
    .filter(isRecord)
    .map((usage) => asNumber(usage.contextWindow))
    .filter((value): value is number => value !== undefined && value > 0)

  return windows.length ? Math.max(...windows) : undefined
}

// 耗时轮次token数统计
const parseStats = (event: ClaudeEvent): CliRunStats | undefined => {
  const usage = isRecord(event.usage) ? event.usage : {}
  const totalTokens = usageTokens(usage)
  const windowTokens = contextWindowTokens(event.modelUsage)

  const values: [keyof CliRunStats, number | undefined][] = [
    ['durationMs', asNumber(event.duration_ms)],
    ['turns', asNumber(event.num_turns)],
    ['totalTokens', totalTokens],
    ['inputTokens', asNumber(usage.input_tokens)],
    ['outputTokens', asNumber(usage.output_tokens)],
    ['cacheReadTokens', asNumber(usage.cache_read_input_tokens)],
    ['cacheCreationTokens', asNumber(usage.cache_creation_input_tokens)],
    ['contextWindowTokens', windowTokens],
  ]

  const stats: CliRunStats = {}
  for (const [key, value] of values) {
    if (value !== undefined) stats[key] = value
  }
  return Object.keys(stats).length ? stats : undefined
}

const outputArgs = (
  prompt: string,
  promptInput: CliPromptInput,
  options?: { model?: string; reasoningEffort?: string },
): string[] => {
  return [
    '--dangerously-skip-permissions',
    ...(options?.model ? ['--model', options.model] : []),
    '-p',
    ...(promptInput === 'argument' ? [prompt] : []),
    '--output-format',
    'stream-json',
    '--verbose',
    ...claudeAppToolArgs(),
  ]
}

export class ClaudeAdapter implements CliAdapter {
  private readonly pendingHost = new Set<string>()
  readonly stopToolConfirmation?: 'completed'
  constructor(private readonly controlledPolicy?: ControlledClaudePolicy) {
    if (controlledPolicy?.appTools) this.stopToolConfirmation = 'completed'
  }
  private hostTool(name: string) {
    const policy = this.controlledPolicy
    // 结构化模式只认结构化结果；工具模式只认本次分配的 MCP 名称。
    if (policy && !policy.appTools) return
    const server = policy?.serverName ?? 'agent_team'
    return appToolNames.find((tool) => name === 'mcp__' + server + '__' + tool)
  }
  readonly id = 'claude' as const
  readonly command = 'claude'
  readonly displayName = 'Claude Code'

  buildArgs(
    prompt: string,
    promptInput: CliPromptInput,
    options?: { model?: string; reasoningEffort?: string },
  ): string[] {
    if (this.controlledPolicy)
      return controlledClaudeArgs({
        prompt,
        promptInput,
        policy: this.controlledPolicy,
        ...options,
      })
    return outputArgs(prompt, promptInput, options)
  }

  buildResumeArgs(
    prompt: string,
    sessionId: string,
    promptInput: CliPromptInput,
    options?: { model?: string; reasoningEffort?: string },
  ): string[] {
    if (this.controlledPolicy)
      return controlledClaudeArgs({
        prompt,
        promptInput,
        sessionId,
        policy: this.controlledPolicy,
        ...options,
      })
    return ['--resume', sessionId, ...outputArgs(prompt, promptInput, options)]
  }

  interactivePlan(): InteractivePlan {
    return {
      args: [
        '--input-format',
        'stream-json',
        // 回显收到的消息，作为插话送达的依据。
        '--replay-user-messages',
      ],
      sessionArgs: ({ sessionId, ...options }) =>
        sessionId
          ? this.buildResumeArgs('', sessionId, 'stdin', options)
          : this.buildArgs('', 'stdin', options),
      connect: (host) =>
        new ClaudeConnection(
          host,
          (line) => this.parseEvents(line),
          this.controlledPolicy?.appTools
            ? this.controlledPolicy.serverName
            : undefined,
        ),
    }
  }

  buildCompactPlan(sessionId: string, instructions?: string) {
    const command = instructions?.trim()
      ? `/compact ${instructions.trim()}`
      : '/compact'

    return {
      protocol: 'claude-stream-json' as const,
      command: this.command,
      // 现在 prompt 走 stdin（`-p -`），runClaudeCompact 需要这份文本写入子进程。
      prompt: command,
      args: this.buildResumeArgs(
        command,
        sessionId,
        promptInputForPlatform(process.platform),
      ),
    }
  }

  parseEvent(line: string): CliEvent | undefined {
    return this.parseEvents(line)[0]
  }

  parseEvents(line: string): CliEvent[] {
    let event: ClaudeEvent
    try {
      event = JSON.parse(line) as ClaudeEvent
    } catch {
      return []
    }

    //session_id是Claude自己的ID，和session.id不是同一个值session.id 由 Agent Team 生成
    const sessionId =
      typeof event.session_id === 'string' ? event.session_id : undefined

    // Claude Code 启动后会发出 system/init，其中 model 是这次实际使用的模型。
    if (event.type === 'system' && event.subtype === 'init') {
      const model = asModelName(event.model)
      return [
        ...(sessionId ? [{ type: 'session' as const, sessionId }] : []),
        ...(model
          ? [{ type: 'model' as const, model, source: 'reported' as const }]
          : []),
      ]
    }
    if (
      this.controlledPolicy &&
      (event.type === 'stream_event' || event.type === 'rate_limit_event')
    )
      return claudeLiveEvents(event)

    if (event.type === 'assistant') {
      // 某些 CLI 将后端拒绝放在带 error 字段的 assistant 事件，而非 result.is_error。
      if (event.error !== undefined && event.error !== null) {
        const text = messageBlocks(event.message)
          .flatMap((block) =>
            block.type === 'text' && typeof block.text === 'string'
              ? [block.text]
              : [],
          )
          .join('\n')

        return [
          {
            type: 'error',
            message: text || String(event.error),
            ...(sessionId ? { sessionId } : {}),
            details: extractProviderErrorDetails({
              error:
                typeof event.error === 'string'
                  ? { code: event.error }
                  : event.error,
            }),
          },
        ]
      }
      const message = isRecord(event.message) ? event.message : {}
      // message.usage 是运行时token数,随执行过程到达，转化成 context，可以实时更新卡片
      const usedTokens = usageTokens(message.usage)

      const contextEvent: CliEvent[] =
        usedTokens === undefined ? [] : [{ type: 'context', usedTokens }]

      // 遍历全部内容，保留带有 id 和工具名的 tool_use,每次调用会生成独立的 tool_start
      const toolEvents = messageBlocks(event.message).flatMap(
        (block): CliEvent[] => {
          if (
            block.type !== 'tool_use' ||
            typeof block.id !== 'string' ||
            typeof block.name !== 'string'
          )
            return []
          const detail = toolDetail(block.name, block.input)

          const events: CliEvent[] = [
            {
              type: 'tool_start',
              toolUseId: block.id,
              toolName: block.name,
              label: TOOL_LABELS[block.name] ?? `调用 ${block.name}`,
              ...(detail ? { detail } : {}),
              ...shellCommand(block.name, block.input),
            },
          ]

          const name = this.hostTool(block.name)
          if (name && !(this.controlledPolicy && event.parent_tool_use_id)) {
            if (this.controlledPolicy?.appTools) this.pendingHost.add(block.id)
            events.push({
              type: 'tool_call',
              toolUseId: block.id,
              toolName: name,
              input: block.input,
            })
          }
          return events
        },
      )

      return [...contextEvent, ...toolEvents]
    }
    if (event.type === 'user') {
      if (
        this.controlledPolicy?.appTools &&
        (event.parent_tool_use_id || event.isReplay)
      )
        return []
      return messageBlocks(event.message).flatMap((block): CliEvent[] => {
        if (
          block.type !== 'tool_result' ||
          typeof block.tool_use_id !== 'string'
        ) {
          return []
        }
        return [
          {
            type: 'tool_end',
            toolUseId: block.tool_use_id,
            failed: this.pendingHost.delete(block.tool_use_id)
              ? !confirmedResult(
                  block,
                  this.controlledPolicy?.appTools?.env.WEFTPILOT_RECEIPT,
                )
              : block.is_error === true,
          },
        ]
      })
    }
    // 任务结束时还会发出 result
    if (event.type !== 'result' && event.type !== 'error') return []
    if (event.is_error || event.type === 'error') {
      return [
        {
          type: 'error',
          message:
            typeof event.result === 'string'
              ? event.result
              : typeof event.message === 'string'
                ? event.message
                : isRecord(event.error) &&
                    typeof event.error.message === 'string'
                  ? event.error.message
                  : Array.isArray(event.errors)
                    ? event.errors
                        .filter(
                          (value): value is string => typeof value === 'string',
                        )
                        .join('\n') || 'Claude Code 执行失败'
                    : 'Claude Code 执行失败',
          details: {
            ...extractProviderErrorDetails(event.result),
            ...extractProviderErrorDetails(event),
          },
          ...(sessionId ? { sessionId } : {}),
        },
      ]
    }
    return this.completedResult(event, sessionId)
  }

  private completedResult(event: ClaudeEvent, sessionId?: string): CliEvent[] {
    const outcome = this.controlledPolicy?.humanRequests
      ? parseStructuredHumanOutput(
          event.structured_output,
          this.controlledPolicy,
        )
      : typeof event.result === 'string'
        ? { type: 'result' as const, answer: event.result }
        : undefined

    if (!outcome) return []
    if (outcome.type !== 'result') return [outcome]

    // CLI 退出成功仍可能拒绝工具。有效业务请求继续由内核处理。
    const denied =
      this.controlledPolicy && hasDeniedTool(event.permission_denials)

    const incomplete =
      outcome.incomplete ??
      (denied &&
      !outcome.humanRequest &&
      !outcome.appRequest &&
      !outcome.teamDispatch
        ? 'RUN_TOOL_DENIED'
        : undefined)

    const stats = parseStats(event)
    return [
      {
        ...outcome,
        ...(incomplete ? { incomplete } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(stats ? { stats } : {}),
      },
    ]
  }
}

const hasDeniedTool = (denials: unknown): boolean =>
  Array.isArray(denials) &&
  denials.some(
    (denial) =>
      isRecord(denial) &&
      typeof denial.tool_name === 'string' &&
      denial.tool_name !== '' &&
      // 跳过一个信息问题不等于拒绝执行操作。
      denial.tool_name !== 'AskUserQuestion',
  )

// 普通工具也可能省略 is_error，空回显不能作为业务工具成功证据。
const confirmedResult = (
  block: ClaudeContentBlock,
  receipt: string | undefined,
) => {
  if (!receipt) return false
  if (block.is_error !== undefined && block.is_error !== false) return false
  const content = block.content
  if (typeof content === 'string') return content.endsWith(receipt)
  return (
    Array.isArray(content) &&
    content.some(
      (item) =>
        isRecord(item) &&
        item.type === 'text' &&
        typeof item.text === 'string' &&
        item.text.endsWith(receipt),
    )
  )
}
