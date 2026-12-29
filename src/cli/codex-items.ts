import type { CliEvent } from './types.js'
import {
  CLARIFICATION_TOOL_NAME,
  PRODUCT_SPEC_TOOL_NAME,
  DISPATCH_TASK_TOOL_NAME,
  REQUEST_APPROVAL_TOOL_NAME,
  PLAN_REVIEW_TOOL_NAME,
  SCHEDULE_MANAGE_TOOL_NAME,
} from './app-tools.js'

type Item = Record<string, unknown>

const isRecord = (value: unknown): value is Item =>
  typeof value === 'object' && value !== null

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

interface ToolInfo {
  toolName: string
  label: string
  detail?: string
}

const mcpToolName = (item: Record<string, unknown>): string | undefined => {
  const server = typeof item.server === 'string' ? item.server : ''
  const tool = typeof item.tool === 'string' ? item.tool : ''
  return shortText([server, tool].filter(Boolean).join('.'))
}

const toolInfo = (item: Record<string, unknown>): ToolInfo | undefined => {
  const described = (
    toolName: string,
    label: string,
    detail: string | undefined,
  ): ToolInfo => ({ toolName, label, ...(detail ? { detail } : {}) })

  switch (item.type) {
    case 'command_execution':
      return described('Bash', '运行命令', shortText(item.command))
    case 'file_change':
      return described('Edit', '修改文件', firstChangedPath(item))
    case 'web_search':
      return described('WebSearch', '搜索资料', shortText(item.query))
    case 'mcp_tool_call':
      return described('MCP', '调用外部工具', mcpToolName(item))
    default:
      return undefined
  }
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

/** exec 与 app-server 共用：条目开始时的进度事件；应用层工具另带原始入参。 */
export const codexToolStarted = (item: Item): CliEvent[] => {
  const tool = toolInfo(item)
  if (typeof item.id !== 'string' || !tool) return []
  const appTool = appToolName(item)
  return [
    { type: 'tool_start', toolUseId: item.id, ...tool },
    // 应用层 MCP 工具（agent_team 服务）：额外吐 tool_call，把原始入参交给应用层
    ...(appTool
      ? [
          {
            type: 'tool_call' as const,
            toolUseId: item.id,
            toolName: appTool,
            input: item.arguments ?? item.input,
          },
        ]
      : []),
  ]
}

export const codexToolEnded = (item: Item, controlled: boolean): CliEvent[] => {
  if (typeof item.id !== 'string' || !toolInfo(item)) return []
  if (controlled && appToolName(item)) return [appToolEnd(item.id, item)]
  const exitCode = item.exit_code
  return [
    {
      type: 'tool_end',
      toolUseId: item.id,
      failed:
        item.status === 'failed' ||
        (typeof exitCode === 'number' && exitCode !== 0),
    },
  ]
}
