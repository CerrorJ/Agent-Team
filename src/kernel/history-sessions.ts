import { ClaudeAdapter } from '../cli/claude-adapter.js'
import { CodexAdapter } from '../cli/codex-adapter.js'
import {
  projectSchema,
  taskSchema,
  type Run,
  type Task,
} from './business-contracts.js'
import type { CliSessionPort } from './cli-session-port.js'
import { sessionObserved } from './conversation-resume.js'
import {
  cliSessionsSchema,
  type CliSessions,
  type CliSessionsInput,
} from './conversation-session-contracts.js'
import { captureTaskEngine } from './task-engine.js'
import type { WorkspaceStore } from './workspace-store.js'

const listLimit = 20

/** 拾线自己建立的会话已经是列表里的对话，不再作为历史会话重复出现。 */
const ownSessionIds = (store: WorkspaceStore): Set<string> =>
  new Set([
    ...store.database
      .prepare(
        'SELECT DISTINCT session_id FROM execution_segments WHERE session_id IS NOT NULL',
      )
      .all()
      .map((row) => String(row.session_id)),
    ...store
      .list('tasks', taskSchema)
      .flatMap((task) => task.historySession?.id ?? []),
  ])

/**
 * 列出用户在项目目录里直接用 CLI 进行过的会话。Codex 会话绑定创建时的模型服务，
 * 而桌面执行不读取用户的 CLI 配置，绑定其他服务的会话打不开，只列出并说明原因。
 */
export const listHistorySessions = async (input: {
  store: WorkspaceStore
  sessions: CliSessionPort
  query: CliSessionsInput
}): Promise<CliSessions> => {
  const { store, sessions, query } = input
  const project = store.get('projects', query.projectId, projectSchema)
  const own = ownSessionIds(store)

  const found = await sessions
    .list({
      adapter:
        query.cli === 'claude' ? new ClaudeAdapter() : new CodexAdapter(),
      cwd: project.repositoryPath,
      limit: listLimit + own.size,
      allProviders: true,
    })
    .catch(() => {
      // 原始错误可能带有本机路径或账号信息，只回传稳定原因。
      throw new Error('CLI_HISTORY_UNAVAILABLE')
    })

  return cliSessionsSchema.parse(
    found
      .filter((session) => !own.has(session.id))
      .slice(0, listLimit)
      .map(({ id, title, updatedAt, provider }) => ({
        id,
        title,
        updatedAt,
        ...(provider && provider !== 'openai'
          ? { incompatibleProvider: provider.slice(0, 200) }
          : {}),
      })),
  )
}

/** 历史会话只能由一个对话继续，且只能使用 CLI 自身登录的模型服务。 */
export const assertHistorySession = (
  store: WorkspaceStore,
  task: Task,
): void => {
  if (!task.historySession) return
  if (ownSessionIds(store).has(task.historySession.id))
    throw new Error('HISTORY_SESSION_IN_USE')

  const profile = captureTaskEngine(store, task).roleSnapshot
    .modelProfileSnapshot

  if (profile && profile.provider !== 'cli-managed')
    throw new Error('HISTORY_MODEL_UNSUPPORTED')
}

/**
 * 首次执行接上历史会话；此前的尝试从未打开过会话（例如限流）时，重试仍然接它，
 * 不能悄悄改成一段没有历史的新会话。
 */
export const captureHistorySession = (
  store: WorkspaceStore,
  task: Task,
  previous: Run[],
): Pick<Run, 'historySessionId'> =>
  task.historySession && !previous.some((run) => sessionObserved(store, run.id))
    ? { historySessionId: task.historySession.id }
    : {}

export const historyContext = (run: Run): string => {
  if (!run.historySessionId) return ''
  return run.workspaceMode === 'shared'
    ? '\n以上任务承接当前会话里已有的内容，请在此基础上继续。'
    : '\n以上任务承接当前会话里已有的内容。此前的会话发生在项目原目录，现在的工作目录是它的独立副本，只包含已提交的内容；请以当前目录为准，不要访问原目录。'
}
