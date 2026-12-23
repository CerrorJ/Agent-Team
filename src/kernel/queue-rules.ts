import { runSchema, taskSchema, type Run } from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 每个对话各占一个 CLI 进程；上限只为保护本机内存，不是业务规则。 */
export const machineSlots = 8

/**
 * 与 Agent-Team 一致，对话之间互不等待，同一工作目录同时只有一位写者：
 * Git 项目的每个对话有独立目录，普通文件夹项目的所有对话共用一个目录。
 * 未知进程仍封锁所属项目，直到所有者核对。
 */
export const queueBlocker = (input: {
  store: WorkspaceStore
  run: Run
  reservedIds?: Set<string>
}): Run['waitingReason'] => {
  const task = input.store.get('tasks', input.run.taskId, taskSchema)
  return executionQueueBlocker({
    ...input,
    dependencyTaskIds: task.dependencyTaskIds ?? [],
  })
}

/** 预检没有 Run；只读取相同的调度上下文，不用伪造 Run 参与判断。 */
export const executionQueueBlocker = (input: {
  store: WorkspaceStore
  run: { id?: string; projectId: string; workDirectory?: string | undefined }
  dependencyTaskIds: string[]
  reservedIds?: Set<string>
}): Run['waitingReason'] => {
  const { store, run, reservedIds } = input
  const runs = store.list('runs', runSchema)
  if (
    runs.some(
      (item) =>
        item.projectId === run.projectId && item.processState === 'uncertain',
    )
  )
    return 'uncertain_project'
  if (
    input.dependencyTaskIds.some(
      (id) => store.get('tasks', id, taskSchema).status !== 'done',
    )
  )
    return 'dependency_acceptance'

  const active = runs.filter(
    (item) =>
      item.id !== run.id &&
      (reservedIds?.has(item.id) ||
        ['preparing', 'running', 'stopping'].includes(item.status)),
  )

  if (active.some((item) => item.workDirectory === run.workDirectory))
    return 'project_busy'
  return active.length >= machineSlots ? 'capacity' : undefined
}

export const projectQueue = (store: WorkspaceStore): Run[] =>
  store
    .list('runs', runSchema)
    .map((run) =>
      run.status === 'queued'
        ? { ...run, waitingReason: queueBlocker({ store, run }) }
        : run,
    )
