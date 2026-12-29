import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import {
  projectSchema,
  runSchema,
  taskSchema,
  type Run,
  type Task,
} from './business-contracts.js'
import { executionBranchExists } from './git-integration.js'
import { backendKey } from './backend-limits.js'
import type { WorkspaceStore } from './workspace-store.js'

export type RunResume = NonNullable<Run['resume']>

/** 工作目录归首个 Run 所有；同一对话后续的 Run 只引用它，不复制也不另建分支。 */
export const workspaceOwnerId = (run: Run): string =>
  run.resume?.workspaceRunId ?? run.id

const conversationRoot = (store: WorkspaceStore, task: Task): Task =>
  task.parentTaskId ? store.get('tasks', task.parentTaskId, taskSchema) : task

/** 一个对话的全部执行：单人对话只有自己；团队协作还包括主理人派给成员的子任务。 */
const conversationRuns = (store: WorkspaceStore, task: Task): Run[] => {
  const root = conversationRoot(store, task)

  const ids = new Set(
    root.collaboration
      ? store
          .list('tasks', taskSchema)
          .filter(
            (item) => item.id === root.id || item.parentTaskId === root.id,
          )
          .map((item) => item.id)
      : [task.id],
  )

  return store
    .list('runs', runSchema)
    .filter((run) => ids.has(run.taskId) && run.startedAt !== null)
}

/**
 * 同一对话的下一次执行沿用上一次的目录与改动，与 Agent-Team 的话题会话一致。
 * 带依赖的旧式编排子任务除外：它的贡献按“基线 + 上游补丁”计算，上游重新验收后必须重建目录。
 */
export const resumableRun = (
  store: WorkspaceStore,
  task: Task,
): Run | undefined => {
  if (task.dependencyTaskIds?.length) return undefined
  const source = conversationRuns(store, task).at(-1)
  if (!source || source.processState !== 'confirmed_ended') return undefined
  if (releasedWorkspace(store, task, source)) return source
  return ownsUsableDirectory(store, source) ? source : undefined
}

/** 目录由所有者清理过、内容还在执行分支上：准备阶段会在原位置重建，会话也能继续。 */
const releasedWorkspace = (
  store: WorkspaceStore,
  task: Task,
  source: Run,
): boolean => {
  if (
    !conversationRoot(store, task).workspaceReleasedAt ||
    !source.executionBranch ||
    existsSync(source.workDirectory)
  )
    return false
  const project = store.get('projects', source.projectId, projectSchema)
  return executionBranchExists(project.repositoryPath, source.executionBranch)
}

/** 目录被所有者清理，或数据恢复到了另一处：不能续写，改从基线重新开始。 */
const ownsUsableDirectory = (store: WorkspaceStore, source: Run): boolean => {
  if (source.workspaceMode === 'shared') return true
  if (source.workspaceMode === 'scratch' || !existsSync(source.workDirectory))
    return false
  const database = store.database.location()
  if (!database) return true
  const owned = join(dirname(database), 'worktrees', workspaceOwnerId(source))
  return (
    existsSync(owned) &&
    !relative(
      realpathSync.native(owned),
      realpathSync.native(source.workDirectory),
    )
  )
}

/** 目录取自对话最近一次执行，CLI 会话则取自同一角色自己的上一次，成员之间不共用会话。 */
export const createResume = (input: {
  store: WorkspaceStore
  source: Run
  task: Task
  role: Run['roleSnapshot']
}): RunResume => {
  const { store, source, task, role } = input
  const isLead = task.collaboration !== undefined

  const own = conversationRuns(store, task)
    .filter(
      (run) =>
        run.taskId === task.id ||
        (run.roleSnapshot.id === role.id &&
          isLead === (run.teamRound !== undefined)),
    )
    .at(-1)

  return {
    sourceRunId: own?.id ?? source.id,
    workspaceRunId: workspaceOwnerId(source),
    sessionId: own ? resumableSession(store, own, role) : null,
  }
}

/**
 * CLI 或模型服务不同就开新会话：另一家服务不认识原会话里的加密推理内容。
 * 上次失败且 CLI 从未报告会话，说明会话本身打不开，再续接只会重复失败。
 */
const resumableSession = (
  store: WorkspaceStore,
  source: Run,
  role: Run['roleSnapshot'],
): string | null => {
  if (source.processState !== 'confirmed_ended') return null
  if (backendKey(source.roleSnapshot) !== backendKey(role)) return null
  if (sessionUnusable(store, source)) return null

  const segment = store.database
    .prepare(
      'SELECT session_id FROM execution_segments WHERE run_id=? AND session_id IS NOT NULL ORDER BY rowid DESC LIMIT 1',
    )
    .get(source.id)

  return typeof segment?.session_id === 'string' ? segment.session_id : null
}

/** 到达协作轮次上限不是 CLI 失败，会话本身完好。 */
const sessionUnusable = (store: WorkspaceStore, source: Run): boolean =>
  source.status === 'failed' &&
  source.failureCode !== 'TEAM_ROUND_LIMIT' &&
  !sessionObserved(store, source.id)

export const sessionObserved = (
  store: WorkspaceStore,
  runId: string,
): boolean =>
  store.database
    .prepare(
      "SELECT 1 FROM workspace_events WHERE aggregate_id=? AND type='run.activity' AND json_extract(data,'$.label')='session' LIMIT 1",
    )
    .get(runId) !== undefined

/** 本次 Run 自己的续接优先，其次是对话已有的会话，最后是首次接上的历史会话。 */
export const runSessionId = (run: Run): string | undefined =>
  run.continuation?.sessionId ?? run.resume?.sessionId ?? run.historySessionId
