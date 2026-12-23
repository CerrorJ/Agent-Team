import { assertExecutionTransition } from '../domain/run-state.js'
import { runSchema, taskSchema, type Run } from './business-contracts.js'
import { stopWaitingRun } from './human-stop.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 主理人等待期间没有自己的 CLI 进程，直接结束；正在执行的成员另行登记停止。 */
export const stopWaitingLead = (store: WorkspaceStore, lead: Run): void => {
  assertExecutionTransition(lead.status, 'stopped')
  store.updateRun({
    ...lead,
    version: lead.version + 1,
    status: 'stopped',
    endedAt: new Date().toISOString(),
    continuation: null,
  })
  const task = store.get('tasks', lead.taskId, taskSchema)
  store.updateTask({ ...task, version: task.version + 1, status: 'ready' })
}

export const activeMemberRun = (
  store: WorkspaceStore,
  lead: Run,
): Run | undefined => {
  const ids = new Set(
    store
      .list('tasks', taskSchema)
      .filter((task) => task.dispatch?.leadRunId === lead.id)
      .map((task) => task.id),
  )

  return store
    .list('runs', runSchema)
    .find(
      (run) =>
        ids.has(run.taskId) &&
        [
          'queued',
          'preparing',
          'running',
          'waiting_input',
          'waiting_approval',
        ].includes(run.status),
    )
}

/** 内核退出时调用：不留下等待中的主理人，避免下次启动时未经用户同意自动继续。 */
export const stopWaitingTeams = (store: WorkspaceStore): void => {
  for (const run of store.list('runs', runSchema))
    if (run.status === 'waiting_team')
      store.transaction(() => {
        const member = activeMemberRun(store, run)
        if (member && member.status.startsWith('waiting_'))
          stopWaitingRun(store, member)
        stopWaitingLead(store, run)
      })
}
