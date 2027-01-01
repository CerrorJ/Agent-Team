import { minimumInteractiveVersion, versionAtLeast } from './cli-version.js'
import { WorkNotStartedError, type OpenRequest } from './interactive.js'
import {
  isRecord,
  RpcRejectedError,
  type JsonRpcClient,
} from './json-rpc-client.js'
import type { CliModelOptions } from './model-options.js'

/** 握手很快；打开会话要启动用户配置的 MCP 服务，慢的机器需要更久。 */
const handshakeTimeoutMs = 20_000
const openTimeoutMs = 60_000

/** 已对照该版本导出的协议核实；更早的版本可能缺少中途插话的回显。 */
const oldestVersion = minimumInteractiveVersion.codex

/** 与 exec 的 --dangerously-bypass-approvals-and-sandbox 相同。 */
const fullAccess = {
  approvalPolicy: 'never',
  sandbox: 'danger-full-access',
} as const

/** 用不到且体积大的通知；命令输出和差异会反复重发全文。 */
const unusedNotifications = [
  'command/exec/outputDelta',
  'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'item/mcpToolCall/progress',
  'item/plan/delta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'mcpServer/startupStatus/updated',
  'thread/status/changed',
]

/** 客户端名可包含空格，例如嵌入桌面时的 Codex Desktop。 */
export const isSupportedCodex = (userAgent: unknown): boolean =>
  versionAtLeast(
    /^[^/\r\n]+\/([0-9]+\.[0-9]+\.[0-9]+)(?=\s|$|[-+])/.exec(
      String(userAgent),
    )?.[1] ?? '',
    oldestVersion,
  )

const fieldsOf = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined

export interface ThreadRequest extends OpenRequest {
  threadEffort?: (effort: string) => void
  handshakeReady?: () => void
  nativeApproval?: boolean
  modelProvider?: string | undefined
}

export interface OpenedThread {
  id: string
  /** Codex 实际使用的模型，供进度展示。 */
  model: string | undefined
}

/** 完成握手并打开会话。此时模型没有收到任何内容，失败都可以改用 exec。 */
export const openCodexThread = async (
  rpc: JsonRpcClient,
  request: ThreadRequest,
): Promise<OpenedThread> => {
  try {
    await handshake(rpc, !!request.handshakeReady)
    request.handshakeReady?.()

    const opened = fieldsOf(
      request.sessionId
        ? await resumeThread(rpc, request, request.sessionId)
        : await startThread(rpc, request),
    )

    verifyOpened(request, opened)
    const id = text(fieldsOf(opened.thread).id)
    if (!id) throw new WorkNotStartedError('protocol_mismatch')
    return { id, model: text(opened.model) }
  } catch (error) {
    if (error instanceof WorkNotStartedError) throw error
    throw new WorkNotStartedError(
      error instanceof RpcRejectedError ? 'open_rejected' : 'open_unanswered',
    )
  }
}

const handshake = async (
  rpc: JsonRpcClient,
  observe: boolean,
): Promise<void> => {
  const response = await rpc.request(
    'initialize',
    {
      clientInfo: { name: 'agent_team', title: 'Agent Team', version: '0.1.0' },
      capabilities: {
        optOutNotificationMethods: observe
          ? unusedNotifications
          : [...unusedNotifications, 'turn/diff/updated', 'turn/plan/updated'],
      },
    },
    handshakeTimeoutMs,
  )

  if (!isSupportedCodex(fieldsOf(response).userAgent))
    throw new WorkNotStartedError('unsupported_version')
  rpc.notify('initialized')
}

/**
 * 不传 cwd，由进程的当前目录决定。实测在 Git 目录里传入 cwd 且使用完全访问时，
 * Codex 会把该目录作为受信任项目写进用户的 config.toml。
 */
const access = (request: ThreadRequest) =>
  request.nativeApproval
    ? { approvalPolicy: 'on-request', sandbox: 'workspace-write' }
    : fullAccess

const startThread = (rpc: JsonRpcClient, request: ThreadRequest) =>
  rpc.request(
    'thread/start',
    { ...access(request), ...(request.model ? { model: request.model } : {}) },
    openTimeoutMs,
  )

/**
 * 续接时必须传 cwd，否则 Codex 沿用旧会话的目录；续接不会写入信任配置。
 * 模型服务同理：不传时会继续使用旧会话的服务而不报错，与角色当前配置不符。
 */
const resumeThread = async (
  rpc: JsonRpcClient,
  request: ThreadRequest,
  threadId: string,
) => {
  const model = request.model ?? (await defaultModel(rpc)).model
  return rpc.request(
    'thread/resume',
    {
      ...access(request),
      threadId,
      cwd: request.cwd,
      excludeTurns: true,
      ...(request.modelProvider
        ? { modelProvider: request.modelProvider }
        : {}),
      ...(model ? { model } : {}),
    },
    openTimeoutMs,
  )
}

/**
 * 没有指定模型表示使用 CLI 的默认值。app-server 续接时会沿用旧会话的模型，
 * 而 exec 使用当前默认值；这里取出默认值明确传入，使两种方式一致。
 */
const defaultModel = async (rpc: JsonRpcClient): Promise<CliModelOptions> => {
  const read = await rpc.request('config/read', {}, handshakeTimeoutMs)
  const configured = text(fieldsOf(fieldsOf(read).config).model)
  if (configured) return { model: configured }

  const listed = fieldsOf(
    await rpc.request(
      'model/list',
      { limit: 64, includeHidden: false },
      handshakeTimeoutMs,
    ),
  )

  const models = Array.isArray(listed.data) ? listed.data.filter(isRecord) : []
  const model = text(models.find((item) => item.isDefault === true)?.model)
  return model ? { model } : {}
}

const verifyOpened = (
  request: ThreadRequest,
  opened: Record<string, unknown>,
) => {
  if (
    request.nativeApproval &&
    (opened.approvalPolicy !== 'on-request' ||
      fieldsOf(opened.sandbox).type !== 'workspaceWrite')
  )
    throw new WorkNotStartedError('protocol_mismatch')
  if (!request.reasoningEffort && typeof opened.reasoningEffort === 'string')
    request.threadEffort?.(opened.reasoningEffort)
}
