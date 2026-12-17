import { assertRetryableExecution } from '../domain/run-state.js'
import {
  runSchema,
  taskSchema,
  type BusinessCommand,
  type Task,
} from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

type ArchiveTask = Extract<BusinessCommand, { type: 'task.archive' }>

/** 在命令事务内整组归档，保留历史 Run 和交付的任务引用。 */
export const archiveTask = (store: WorkspaceStore, command: ArchiveTask) => {
  const task = store.get('tasks', command.taskId, taskSchema)
  if (task.archivedAt) return { id: task.id }
  if (task.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT')
  if (task.purpose === 'role_trial' || task.parentTaskId)
    throw new Error('TASK_ARCHIVE_LINKED')

  const group =
    task.purpose === 'team_parent'
      ? [
          task,
          ...store
            .list('tasks', taskSchema)
            .filter((child) => child.parentTaskId === task.id),
        ]
      : [task]

  const ids = new Set(group.map((item) => item.id))
  for (const run of store.list('runs', runSchema)) {
    if (!ids.has(run.taskId)) continue
    assertRetryableExecution({
      state: run.status,
      processState: run.processState,
    })
  }

  const archivedAt = new Date().toISOString()
  for (const item of group)
    store.updateTask({ ...item, version: item.version + 1, archivedAt })
  return { id: task.id }
}

export const assertTaskNotArchived = (task: Task): void => {
  if (task.archivedAt) throw new Error('TASK_ARCHIVED')
}
