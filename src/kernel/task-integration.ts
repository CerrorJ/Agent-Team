import { assertReviewedTree } from './merge-preview.js'
import { existsSync } from 'node:fs'
import {
  deliverySchema,
  projectSchema,
  runSchema,
  taskSchema,
  type Run,
  type Task,
} from './business-contracts.js'
import { workspaceOwnerId } from './conversation-resume.js'
import {
  commitRunWorkspace,
  executionBranchExists,
  mergeIntoCurrentBranch,
  removeRunWorktree,
} from './git-integration.js'
import { validateRunContinuation } from './git-workspace.js'
import { verifyProjectDirectory } from './directory-identity.js'
import { runGitCommand } from './git-command.js'
import type {
  DeliveryMergeCommand,
  TaskReleaseWorkspaceCommand,
  TaskRenameCommand,
} from './integration-contracts.js'
import { runWorkspaceMode } from './run-workspace.js'
import { assertTaskNotArchived } from './task-archive.js'
import type { WorkspaceStore } from './workspace-store.js'

type IntegrationCommand = DeliveryMergeCommand | TaskReleaseWorkspaceCommand

/**
 * Git 操作在事务外完成，闭包只登记结果。合并成功而登记失败时再次提交即可：
 * 已包含的提交会被识别出来，不会重复合并。
 */
export const prepareIntegration = (input: {
  store: WorkspaceStore
  command: IntegrationCommand
  dataDirectory: string
}): (() => { id: string }) =>
  input.command.type === 'delivery.merge'
    ? prepareMerge({ ...input, command: input.command })
    : prepareRelease({ ...input, command: input.command })

const prepareMerge = (input: {
  store: WorkspaceStore
  command: DeliveryMergeCommand
  dataDirectory: string
}): (() => { id: string }) => {
  const { store, command, dataDirectory } = input
  const delivery = store.get('deliveries', command.deliveryId, deliverySchema)
  const task = store.get('tasks', delivery.taskId, taskSchema)
  assertMergeable(store, task, command)

  const run = store.get('runs', delivery.runId, runSchema)
  if (runWorkspaceMode(run) !== 'isolated' || !delivery.diff.trim())
    throw new Error('MERGE_NOTHING')
  const project = store.get('projects', task.projectId, projectSchema)
  verifyProjectDirectory(project)

  const verify = (tree: string) =>
    assertReviewedTree(project.repositoryPath, run, tree, delivery.diff)

  const commit = workspaceCommit({ project, run, task, dataDirectory, verify })
  verify(commit)

  const merged = mergeIntoCurrentBranch({
    project,
    branch: command.branch,
    preview: command.preview,
    commit,
    message: `合并：${task.title}`,
  })

  return () => {
    const current = store.get('tasks', task.id, taskSchema)
    if (current.version !== task.version) throw new Error('VERSION_CONFLICT')
    store.updateTask({
      ...current,
      version: current.version + 1,
      integration: {
        deliveryId: delivery.id,
        branch: command.branch,
        commit: merged,
        mergedAt: new Date().toISOString(),
      },
    })
    return { id: task.id }
  }
}

/** 目录还在就先存入分支；已清理的对话直接取分支，两种情况都不猜测其他来源。 */
const workspaceCommit = (input: {
  verify: (tree: string) => void
  project: ReturnType<typeof projectSchema.parse>
  run: Run
  task: Task
  dataDirectory: string
}): string => {
  const { project, run, task, dataDirectory } = input
  if (existsSync(run.workDirectory)) {
    validateRunContinuation({ project, run, dataDirectory })
    return commitRunWorkspace(run, task.title, input.verify)
  }
  if (!executionBranchExists(project.repositoryPath, run.executionBranch))
    throw new Error('MERGE_SOURCE_MISSING')
  return runGitCommand(project.repositoryPath, [
    'rev-parse',
    '--verify',
    `refs/heads/${run.executionBranch}^{commit}`,
  ])
}

const assertMergeable = (
  store: WorkspaceStore,
  task: Task,
  command: DeliveryMergeCommand,
): void => {
  assertTaskNotArchived(task)
  if (task.version !== command.expectedTaskVersion)
    throw new Error('VERSION_CONFLICT')
  // 团队成员的改动都在同一目录里，由团队对话统一合并。
  if (task.parentTaskId) throw new Error('MERGE_NOTHING')
  if (task.status !== 'done') throw new Error('MERGE_NOT_ACCEPTED')

  const runs = store.list('runs', runSchema)
  const latest = runs.filter((run) => run.taskId === task.id).at(-1)
  const delivery = store.get('deliveries', command.deliveryId, deliverySchema)
  if (latest?.id !== delivery.runId) throw new Error('STALE_DELIVERY')
  // 尚未建立目录的执行已固定基准，合并会让它们因基准变化而失败。
  if (
    runs.some(
      (run) =>
        run.projectId === task.projectId &&
        ['queued', 'preparing'].includes(run.status),
    )
  )
    throw new Error('MERGE_PROJECT_BUSY')
}

/** 一段对话的全部隔离目录：团队协作共用一个，旧式固定分工每个子任务各一个。 */
export const conversationWorkspaces = (runs: Run[], tasks: Task[]): Run[] => {
  const ids = new Set(tasks.map((task) => task.id))
  const owners = new Map<string, Run>()
  for (const run of runs)
    if (
      ids.has(run.taskId) &&
      run.startedAt !== null &&
      runWorkspaceMode(run) === 'isolated'
    )
      owners.set(workspaceOwnerId(run), run)
  return [...owners.values()]
}

export const conversationTasks = (tasks: Task[], root: Task): Task[] => [
  root,
  ...tasks.filter((task) => task.parentTaskId === root.id),
]

/** 完成或已删除、且没有执行仍可能写入时，目录才可以清理。 */
export const workspaceReleasable = (root: Task, runs: Run[]): boolean =>
  (root.status === 'done' || root.archivedAt !== undefined) &&
  root.compaction?.status !== 'running' &&
  runs.every((run) =>
    ['confirmed_ended', 'not_started'].includes(run.processState),
  )

const prepareRelease = (input: {
  store: WorkspaceStore
  command: TaskReleaseWorkspaceCommand
  dataDirectory: string
}): (() => { id: string }) => {
  const { store, command, dataDirectory } = input
  const root = store.get('tasks', command.taskId, taskSchema)
  if (root.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT')
  if (root.parentTaskId) throw new Error('WORKSPACE_NOT_RELEASABLE')

  const tasks = conversationTasks(store.list('tasks', taskSchema), root)
  const ids = new Set(tasks.map((task) => task.id))

  const runs = store
    .list('runs', runSchema)
    .filter((run) => ids.has(run.taskId))

  if (!workspaceReleasable(root, runs))
    throw new Error('WORKSPACE_NOT_RELEASABLE')

  const project = store.get('projects', root.projectId, projectSchema)
  verifyProjectDirectory(project)
  for (const run of conversationWorkspaces(runs, tasks)) {
    if (!existsSync(run.workDirectory)) continue
    validateRunContinuation({ project, run, dataDirectory })
    commitRunWorkspace(run, root.title)
    removeRunWorktree(project, run)
  }

  return () => {
    const current = store.get('tasks', root.id, taskSchema)
    if (current.version !== root.version) throw new Error('VERSION_CONFLICT')
    store.updateTask({
      ...current,
      version: current.version + 1,
      workspaceReleasedAt: new Date().toISOString(),
    })
    return { id: root.id }
  }
}

export const renameTask = (
  store: WorkspaceStore,
  command: TaskRenameCommand,
): { id: string } => {
  const task = store.get('tasks', command.taskId, taskSchema)
  assertTaskNotArchived(task)
  if (task.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT')
  store.updateTask({ ...task, version: task.version + 1, title: command.title })
  return { id: task.id }
}
